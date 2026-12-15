/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use exports::sunbird::plugin::rewrite_handler::Verdict;
use serde_json::Value as Json;
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer},
    rewrite::{intercept, set_raw_json},
    settings::{Kind, Spec, define},
    storage,
    stores::{Cell as StoreCell, sql},
    ui::{Action, Choice, MenuAction, MenuTarget, add_menu_action, choose, current_place, toast},
};
use sunbird_sdk::Event;

use crate::policy::{Account, Channels, Mode, Preferences, decode, encode, quiet_call, snowflake, storage_key, valid_id};

const CALL_CREATE: u32 = 1;
const CALL_UPDATE: u32 = 2;
const READY: u32 = 3;
const CHANNEL_CHANGED: u32 = 4;
const CHANNEL_DELETED: u32 = 5;
const MENU: u32 = 6;
const REFRESH: u32 = 7;

const MANAGE: &str = "ignoreCallsManage";
const TITLE: &str = "Sonnerie de la conversation";
const PRIVATE_SCOPE: &str = include_str!("../../message-logger-native/src/scope.sql");
const CACHE_SQL: &str = include_str!("cache.sql");

struct Handles {
    _events: Vec<Subscription>,
    _menus: Vec<Action>,
}

thread_local! {
    static HANDLES: RefCell<Option<Handles>> = const { RefCell::new(None) };
    static EXPECTED: Cell<Option<u64>> = const { Cell::new(None) };
    static SEQUENCE: Cell<u64> = const { Cell::new(0) };
    static ACTIVE: RefCell<Option<Preferences>> = const { RefCell::new(None) };
    static PROMPT: Cell<Option<u64>> = const { Cell::new(None) };
    static REFRESHING: Cell<Option<Account>> = const { Cell::new(None) };
}

fn next_id() -> Option<u64> {
    let next = SEQUENCE.get().checked_add(1)?;
    SEQUENCE.set(next);
    Some(next)
}

fn owner() -> Option<u64> {
    current_user().filter(|&id| valid_id(id) && EXPECTED.get().is_none_or(|known| id == known))
}

fn read_preferences(id: u64) -> Option<Channels> {
    match storage::get(&storage_key(id)) {
        Some(raw) => decode(&raw, id),
        None => Some(Channels::new()),
    }
}

fn current(account: Account) -> bool {
    owner() == Some(account.owner)
        && ACTIVE.with_borrow(|active| active.as_ref().is_some_and(|active| active.account == account))
}

fn observe_owner() -> Option<Account> {
    let Some(owner) = owner() else {
        ACTIVE.take();
        PROMPT.set(None);
        return None;
    };
    if let Some(account) = ACTIVE.with_borrow(|active| active.as_ref().map(|active| active.account))
        && account.owner == owner
    {
        return Some(account);
    }
    let account = Account { owner, generation: next_id()? };
    let durable = read_preferences(owner);
    if self::owner() != Some(owner) {
        return None;
    }
    ACTIVE.replace(Some(Preferences::new(account, durable)));
    PROMPT.set(None);
    queue_refresh(account);
    Some(account)
}

fn queue_refresh(account: Account) {
    if REFRESHING.get() != Some(account) {
        REFRESHING.set(Some(account));
        defer(REFRESH, account.generation);
    }
}

async fn checked_channels(account: Account, requested: &Channels, peer: Option<u64>) -> Option<Channels> {
    if !current(account) {
        return None;
    }
    if requested.is_empty() {
        return Some(Channels::new());
    }
    let ids = Json::Array(requested.iter().map(|id| Json::String(id.to_string())).collect());
    // Bind this batched query's channel from the outer row and use an empty guild
    // to select the same private-room witness the local journal already uses.
    let scope = PRIVATE_SCOPE.replace("?2", "input_rooms.id").replace("?3", "''");
    let query = CACHE_SQL.replace("/* PRIVATE_SCOPE */", &scope);
    let response = sql(query, vec![
        account.owner.to_string(), ids.to_string(), peer.map(|peer| peer.to_string()).unwrap_or_default(),
    ]).await.ok()?;
    if !current(account) || response.rows.len() > requested.len() {
        return None;
    }
    let mut result = Channels::new();
    for row in response.rows {
        let [StoreCell::Text(id)] = row.as_slice() else { return None };
        let id = snowflake(id)?;
        if !requested.contains(&id) || !result.insert(id) {
            return None;
        }
    }
    Some(result)
}

async fn refresh(generation: u64) {
    let Some(account) = REFRESHING.get().filter(|account| account.generation == generation) else { return };
    let snapshot = ACTIVE.with_borrow(|active| {
        let active = active.as_ref().filter(|active| active.account == account)?;
        Some((active.revision, active.rules()))
    });
    let checked = match snapshot.as_ref() {
        Some((_, requested)) => checked_channels(account, requested, None).await,
        None => None,
    };
    if REFRESHING.get() != Some(account) {
        return;
    }
    REFRESHING.set(None);
    if !current(account) {
        return;
    }
    if let Some((revision, _)) = snapshot {
        let retry = ACTIVE.with_borrow_mut(|active| {
            let Some(active) = active else { return false };
            if active.revision != revision {
                return true;
            }
            // On an unreadable or inaccessible cache, let Discord process the rings.
            active.verify(account, revision, checked.unwrap_or_default());
            false
        });
        if retry {
            queue_refresh(account);
        }
    }
}

fn current_private_channel() -> Option<u64> {
    let place = current_place();
    if place.guild.is_some() {
        return None;
    }
    place.channel.filter(|&channel| valid_id(channel))
}

fn choice(label: &str) -> Choice {
    Choice { label: label.to_owned(), icon: None, danger: false }
}

#[derive(Clone, Copy)]
enum ContextMenu {
    Person(u64),
    Conversation(u64),
}

async fn manage(menu: Option<ContextMenu>) {
    let Some(account) = observe_owner() else { return };
    let Some(channel) = current_private_channel() else {
        if menu.is_none() {
            toast("Ouvre un message privé ou un groupe privé pour gérer sa sonnerie.");
        }
        return;
    };
    let peer = match menu {
        Some(ContextMenu::Person(id)) if valid_id(id) && id != account.owner => Some(id),
        Some(ContextMenu::Conversation(id)) if id == channel => None,
        None => None,
        _ => return,
    };
    let Some(ticket) = next_id() else { return };
    PROMPT.set(Some(ticket));
    let rooms = Channels::from([channel]);
    let still_open = || current(account) && current_private_channel() == Some(channel) && PROMPT.get() == Some(ticket);
    let allowed = checked_channels(account, &rooms, peer).await;
    if !still_open() {
        return;
    }
    if allowed != Some(rooms.clone()) {
        toast("Cette conversation privée n’a pas pu être vérifiée pour le compte actif.");
        return;
    }

    let status = ACTIVE.with_borrow(|active| active.as_ref().map(|active| active.mode(channel)));
    let message = match status {
        Some(Mode::Ring) => "Discord fait sonner cette conversation.",
        Some(Mode::Temporary) => "La sonnerie est ignorée jusqu’au changement de compte ou au redémarrage.",
        Some(Mode::Permanent) => "La sonnerie est ignorée durablement pour ce compte.",
        None => return,
    };
    let picked = choose(
        Some(TITLE.to_owned()),
        Some(message.to_owned()),
        vec![choice("Ignorer temporairement"), choice("Ignorer durablement"), choice("Rétablir la sonnerie")],
    ).await;
    let mode = match picked {
        Some(0) => Mode::Temporary,
        Some(1) => Mode::Permanent,
        Some(2) => Mode::Ring,
        _ => return,
    };
    if !still_open() {
        return;
    }
    let revision = ACTIVE.with_borrow(|active| active.as_ref().map(|active| active.revision));
    let allowed = checked_channels(account, &rooms, peer).await;
    if !still_open() || allowed != Some(rooms) {
        return;
    }
    let applied = ACTIVE.with_borrow_mut(|active| active.as_mut().is_some_and(|active| {
        Some(active.revision) == revision && active.change(channel, mode, |channels| {
            storage::set(&storage_key(account.owner), &encode(account.owner, channels)).is_ok()
        })
    }));
    if applied {
        toast(match mode {
            Mode::Temporary => "Sonnerie ignorée temporairement pour cette conversation.",
            Mode::Permanent => "Sonnerie ignorée pour cette conversation sur ce compte.",
            Mode::Ring => "Sonnerie rétablie pour cette conversation.",
        });
    } else {
        toast("Impossible d’enregistrer ce réglage de sonnerie. La préférence précédente a été gardée.");
    }
}

fn unfiltered() -> Filter {
    Filter { channel: None, guild: None, author: None }
}

struct MidnightcordIgnoreCalls;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [rewrite],
    enabled: false,
    description: "Ignore la sonnerie des messages privés et groupes privés choisis.",
    author: "Midnightcord, port d’IgnoreCalls par TheArmagan et thororen",
    version: "0.1.0",
)]
impl Plugin for MidnightcordIgnoreCalls {
    async fn init() -> Result<(), String> {
        let calls = [Event::CallCreate.name(), "CALL_UPDATE"];
        let mut events = Vec::new();
        for (index, event) in calls.into_iter().enumerate() {
            let tag = if index == 0 { CALL_CREATE } else { CALL_UPDATE };
            events.push(intercept(tag, event, unfiltered()).map_err(|error| {
                format!("IgnoreCalls ne peut pas vérifier les sonneries sur ce build ({event} : {}).", error.name())
            })?);
        }
        for (tag, event) in [
            (READY, Event::Ready), (READY, Event::ReadySupplemental),
            (CHANNEL_CHANGED, Event::ChannelCreate), (CHANNEL_CHANGED, Event::ChannelUpdate),
            (CHANNEL_DELETED, Event::ChannelDelete),
        ] {
            if let Ok(subscription) = subscribe(tag, event.name(), unfiltered()) {
                events.push(subscription);
            }
        }
        define(&[Spec {
            key: MANAGE.to_owned(),
            title: "Gérer la sonnerie du message privé ouvert".to_owned(),
            description: Some("Fonctionne aussi dans les groupes privés. Les préférences sont propres au compte.".to_owned()),
            kind: Kind::Button(None),
        }]);
        let action = MenuAction {
            row: choice(TITLE),
            priority: 0,
            conditional: true,
            children: Vec::new(),
        };
        let menus = [MenuTarget::User, MenuTarget::Channel].into_iter()
            .filter_map(|target| add_menu_action(MENU, target, &action).ok()).collect();
        HANDLES.set(Some(Handles { _events: events, _menus: menus }));
        observe_owner();
        Ok(())
    }

    async fn account_switched(user: u64) {
        EXPECTED.set(Some(user));
        ACTIVE.take();
        PROMPT.set(None);
        REFRESHING.set(None);
        observe_owner();
    }

    async fn deferred(tag: u32, generation: u64) {
        if tag == REFRESH {
            refresh(generation).await;
        }
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        let Some(account) = observe_owner() else { return };
        if tag == READY {
            queue_refresh(account);
        } else if matches!(tag, CHANNEL_CHANGED | CHANNEL_DELETED)
            && let Some(id) = payload.channel().or_else(|| payload.id()) {
            let selected = current_private_channel() == Some(id);
            let was_muted = ACTIVE.with_borrow_mut(|active| {
                let Some(active) = active else { return false };
                let was_muted = active.mode(id) != Mode::Ring;
                if selected {
                    PROMPT.set(None);
                }
                if selected || was_muted {
                    active.channel_changed(id, tag == CHANNEL_DELETED);
                }
                was_muted
            });
            if was_muted && tag == CHANNEL_CHANGED {
                queue_refresh(account);
            }
        }
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if !matches!(tag, CALL_CREATE | CALL_UPDATE) || payload.guild().is_some() {
            return Verdict::Keep;
        }
        let Some(account) = observe_owner() else { return Verdict::Keep };
        let json = payload.json();
        let Some(channel) = payload.channel().or_else(|| {
            json.get("channel_id").and_then(|id| id.text()).as_deref().and_then(snowflake)
        }) else { return Verdict::Keep };
        let muted = ACTIVE.with_borrow(|active| active.as_ref()
            .is_some_and(|active| active.may_silence(account, channel)));
        if muted && let Some(data) = quiet_call(&json.to_text(), account.owner, channel)
            && current(account) {
            let _ = set_raw_json(payload, &data);
        }
        Verdict::Keep
    }

    async fn setting_pressed(key: String) {
        if key == MANAGE {
            manage(None).await;
        }
    }

    fn menu_action_visible(tag: u32, target: MenuTarget, id: u64) -> bool {
        if tag != MENU || !valid_id(id) || owner().is_none() {
            return false;
        }
        match target {
            MenuTarget::User => owner() != Some(id) && current_private_channel().is_some(),
            MenuTarget::Channel => current_private_channel() == Some(id),
            MenuTarget::Guild => false,
        }
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, id: u64) {
        if tag != MENU || child.is_some() {
            return;
        }
        match target {
            MenuTarget::User => manage(Some(ContextMenu::Person(id))).await,
            MenuTarget::Channel => manage(Some(ContextMenu::Conversation(id))).await,
            MenuTarget::Guild => {},
        }
    }
}
