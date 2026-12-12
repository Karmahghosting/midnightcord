/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{cell::RefCell, collections::hash_map::DefaultHasher, hash::{Hash, Hasher}};

use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::{Kind, Value},
    storage,
    types::Place,
    ui::{
        Action, Choice, Component, Dialog, DialogSize, MenuAction, MenuTarget, Mounted, Node,
        ProfileTab, Text, TextStyle, add_menu_action, add_profile_tab, current_place, open_dialog, toast,
    },
};
use sunbird_sdk::Event;

use crate::guild_roster::{RosterValue, read_roster, roster_room};
use crate::native_view::{MenuOffer, active_tick};
use crate::stats::{Location, MAX_STORAGE_BYTES, MAX_TOTALS, Room, Totals, Tracker, Update, format_seconds, is_id};

const READY: u32 = 1;
const VOICE: u32 = 2;
const BATCH: u32 = 3;
const PROFILE: u32 = 4;
const TICK: u32 = 5;
const USER_MENU: u32 = 6;
const VIEW_TICK: u32 = 7;
const GUILD_ROSTER: u32 = 9;
#[cfg(feature = "local-voice-intent")]
const JOIN_REQUEST: u32 = 8;
const FIRST_PROFILE_VIEW: u32 = 10;
const SAVE_INTERVAL: u32 = 30_000;
const MAX_BATCH: usize = 256;
const INACTIVE: &str = "Aucune durée observée sur cet appareil.";

#[derive(Clone, Copy)]
enum Surface {
    Profile,
    UserMenu,
}

struct View {
    tag: u32,
    owner: u64,
    user: u64,
    seconds: u64,
    node: Node,
    _mount: Mounted,
}

struct State {
    tracker: Tracker,
    can_save: bool,
    last_save: u64,
    tab: Option<ProfileTab>,
    user_menu: Option<Action>,
    menu_offer: Option<MenuOffer>,
    view: Option<View>,
    next_view: u32,
    subscriptions: Vec<Subscription>,
    #[cfg(feature = "local-voice-intent")]
    _local_join: Option<Mounted>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State {
        tracker: Tracker::new(None, Totals::default()),
        can_save: false,
        last_save: 0,
        tab: None,
        user_menu: None,
        menu_offer: None,
        view: None,
        next_view: FIRST_PROFILE_VIEW,
        subscriptions: Vec::new(),
        #[cfg(feature = "local-voice-intent")]
        _local_join: None,
    });
}

fn current_account() -> Option<u64> {
    host::current_user().filter(|&user| is_id(user))
}

fn account_key(owner: u64) -> String {
    format!("voice-time-v1-{owner}")
}

fn read_totals(owner: u64) -> Option<Totals> {
    let Some(text) = storage::get(&account_key(owner)) else { return Some(Totals::default()) };
    if text.len() > MAX_STORAGE_BYTES { return None; }
    let data = Value::parse(&text)?;
    if data.get("version")?.unsigned() != Some(1) { return None; }
    let totals = data.get("totals")?;
    if totals.kind() != Kind::Array { return None; }
    let items = totals.items();
    if items.len() > MAX_TOTALS { return None; }
    let mut pairs = Vec::with_capacity(items.len());
    for item in items {
        let pair = item.items();
        let [user, duration] = pair.as_slice() else { return None };
        pairs.push((user.unsigned()?, duration.unsigned()?));
    }
    Totals::from_pairs(owner, pairs)
}

fn text(value: String) -> Component {
    Component::Text(Text { value, style: TextStyle::Body, color: None })
}

fn voice_duration(seconds: u64) -> String {
    if seconds == 0 { INACTIVE.into() }
    else { format!("Temps passé ensemble en vocal · {}", format_seconds(seconds)) }
}

impl State {
    fn save(&mut self) {
        if self.can_save && let Some((owner, value)) = self.tracker.saved_value()
            && storage::set(&account_key(owner), &value).is_ok()
        {
            self.tracker.mark_saved();
        }
    }

    fn close_view(&mut self) {
        if let Some(view) = self.view.take() {
            // The profile can be suspended while another native modal is visible.
            let _ = view.node.update(&text(INACTIVE.into()));
        }
    }

    fn select_account(&mut self, current: Option<u64>, now: u64) {
        if self.tracker.owner() == current { return; }
        self.close_view();
        self.menu_offer = None;
        self.save();
        let totals = current.and_then(read_totals);
        self.can_save = totals.is_some();
        self.last_save = now;
        self.tracker = Tracker::new(current, totals.unwrap_or_default());
    }

    fn show(&mut self, owner: u64, user: u64, surface: Surface) {
        self.close_view();
        if owner == user || !is_id(user) || current_account() != Some(owner) {
            return;
        }
        let seconds = self.tracker.seconds(owner, user);
        if matches!(surface, Surface::UserMenu) && seconds == 0 {
            return;
        }
        let tag = self.next_view;
        let Some(next_tag) = tag.checked_add(1) else { return };
        self.next_view = next_tag;
        let Ok(node) = Node::create(tag, &text(voice_duration(seconds))) else {
            if matches!(surface, Surface::UserMenu) {
                toast("Impossible d’afficher le temps vocal.");
            }
            return;
        };
        let mounted = match surface {
            Surface::Profile => {
                let Some(tab) = self.tab.as_ref() else { return };
                tab.show(user, &node)
            }
            Surface::UserMenu => open_dialog(&Dialog {
                title: "Temps vocal".to_owned(),
                subtitle: Some("Cumuls observés sur cet appareil".to_owned()),
                size: DialogSize::Small,
            }, &node, None),
        };
        if let Ok(mount) = mounted {
            self.view = Some(View { tag, owner, user, seconds, node, _mount: mount });
            host::defer(VIEW_TICK, u64::from(tag));
        } else if matches!(surface, Surface::UserMenu) {
            toast("Impossible d’afficher le temps vocal.");
        }
    }

    fn refresh_view(&mut self) {
        let Some(view) = self.view.as_mut() else { return };
        let seconds = self.tracker.seconds(view.owner, view.user);
        if view.seconds != seconds && view.node.update(&text(voice_duration(seconds))).is_ok() { view.seconds = seconds; }
    }
}

fn device_tag(payload: &Value) -> Option<u64> {
    let session = payload.get("session_id")?.text()?;
    if session.is_empty() || session.len() > 128 || session.chars().any(char::is_control) { return None; }
    // Keep an in-memory tag only. No session identifier is stored to disk.
    let mut tag = DefaultHasher::new();
    session.hash(&mut tag);
    Some(tag.finish())
}

fn id(payload: &Value, field: &str) -> Option<u64> {
    payload.get(field)?.unsigned().filter(|&id| is_id(id))
}

impl RosterValue for Value {
    fn field(&self, key: &str) -> Option<Self> { self.get(key) }
    fn id(&self) -> Option<u64> { self.unsigned() }
    fn array(&self) -> Option<Vec<Self>> { (self.kind() == Kind::Array).then(|| self.items()) }
    fn is_null(&self) -> bool { self.kind() == Kind::Null }
    fn is_false(&self) -> bool { self.boolean() == Some(false) }
}

fn observe_guild_roster(tracker: &mut Tracker, value: &Value, owner: u64, now: u64) {
    let Some(guild) = id(value, "id") else { return };
    let active = tracker.room();
    if active.is_some_and(|room| room.guild != Some(guild)) { return; }
    let place = current_place();
    if let Some(room) = roster_room(active, place.channel, place.guild, guild)
        && let Some((own, peers)) = read_roster(value, owner, room)
        && let Some(device) = device_tag(&own)
    {
        tracker.seed_guild_roster(now, owner, room, device, peers);
    }
}

fn parse_guild(payload: &Value, inherited: Option<u64>) -> Option<Option<u64>> {
    match payload.get("guild_id") {
        Some(value) if value.kind() == Kind::Null => Some(None),
        Some(value) => value.unsigned().filter(|&id| is_id(id)).map(Some),
        None => Some(inherited),
    }
}

fn parse_update(value: &Value, inherited: Option<u64>) -> Option<Update> {
    let user = id(value, "user_id")?;
    let guild = parse_guild(value, inherited)?;
    let channel = value.get("channel_id")?;
    let location = if channel.kind() == Kind::Null { Location::Left(guild) }
    else { Location::Joined(Room { channel: channel.unsigned().filter(|&id| is_id(id))?, guild }) };
    Some(Update { user, device: device_tag(value), location })
}

fn batch_updates(value: &Value, inherited: Option<u64>, depth: u8, budget: &mut usize, output: &mut Vec<Update>) {
    if depth > 3 || *budget == 0 { return; }
    *budget -= 1;
    match value.kind() {
        Kind::Array => {
            for item in value.items() {
                if *budget == 0 { break; }
                batch_updates(&item, inherited, depth + 1, budget, output);
            }
        }
        Kind::Object => {
            if let Some(update) = parse_update(value, inherited) {
                output.push(update);
            } else if let Some(states) = value.get("voice_states")
                && let Some(guild) = parse_guild(value, inherited.or_else(|| id(value, "id")))
            {
                batch_updates(&states, guild, depth + 1, budget, output);
            }
        }
        _ => {}
    }
}

fn update(change: impl FnOnce(&mut State, u64, u64)) {
    let account = current_account();
    let now = host::now();
    STATE.with_borrow_mut(|state| {
        state.select_account(account, now);
        if let Some(owner) = account { change(state, owner, now); }
    });
}

struct MidnightcordVoiceStats;

macro_rules! define_voice_stats {
    ($($join_handler:tt)*) => {
#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [gateway],
    enabled: false,
    description: "Affiche dans les profils le temps passé ensemble en vocal sur cet appareil.",
    author: "Midnightcord, port de VoiceStats par Moowi",
    version: "0.1.0",
)]
impl Plugin for MidnightcordVoiceStats {
    async fn init() -> Result<(), String> {
        let scope = Filter { channel: None, guild: None, author: None };
        let tab = add_profile_tab(PROFILE, "Temps vocal", 0).ok();
        let user_menu = add_menu_action(USER_MENU, MenuTarget::User, &MenuAction {
            row: Choice { label: "Temps passé ensemble en vocal".to_owned(), icon: None, danger: false },
            priority: 0,
            conditional: true,
            children: Vec::new(),
        }).ok();
        if tab.is_none() && user_menu.is_none() {
            return Err("Ce client Sunbird ne fournit aucun accès au temps vocal.".into());
        }
        let mut subscriptions = vec![subscribe(READY, Event::Ready.name(), scope)?, subscribe(VOICE, Event::VoiceStateUpdate.name(), scope)?];
        if let Ok(batch) = subscribe(BATCH, Event::VoiceStateUpdateBatch.name(), scope) { subscriptions.push(batch); }
        subscriptions.extend([Event::GuildCreate, Event::GuildDelete].into_iter()
            .filter_map(|event| subscribe(GUILD_ROSTER, event.name(), scope).ok()));
        #[cfg(feature = "local-voice-intent")]
        let local_join = sunbird::plugin::ui::hook_voice_join_requests(JOIN_REQUEST).ok();
        STATE.with_borrow_mut(|state| {
            state.tab = tab;
            state.user_menu = user_menu;
            state.subscriptions = subscriptions;
            #[cfg(feature = "local-voice-intent")]
            { state._local_join = local_join; }
            state.select_account(current_account(), host::now());
        });
        host::defer(TICK, 1);
        Ok(())
    }

    async fn account_switched(user: u64) {
        let account = current_account().filter(|&current| current == user);
        let now = host::now();
        STATE.with_borrow_mut(|state| {
            state.select_account(None, now);
            state.select_account(account, now);
        });
    }

    $($join_handler)*

    async fn gateway_event(tag: u32, payload: &Payload) {
        update(|state, owner, now| {
            let value = payload.json();
            if tag == READY {
                if value.get("user").and_then(|user| id(&user, "id")) == Some(owner)
                    && let Some(device) = device_tag(&value)
                {
                    state.tracker.ready(owner, device);
                }
            } else if tag == VOICE {
                if let Some(voice) = parse_update(&value, None) { state.tracker.observe(now, &[voice]); }
            } else if tag == BATCH {
                let mut updates = Vec::new();
                let mut budget = MAX_BATCH;
                batch_updates(&value, None, 0, &mut budget, &mut updates);
                if !updates.is_empty() { state.tracker.observe(now, &updates); }
            } else if tag == GUILD_ROSTER {
                if payload.event() == Event::GuildDelete.name() {
                    if let Some(guild) = id(&value, "id") { state.tracker.end_guild_call(owner, guild, now); }
                } else {
                    observe_guild_roster(&mut state.tracker, &value, owner, now);
                }
            }
            state.refresh_view();
        });
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        update(|state, owner, now| match (tag, event) {
            (PROFILE, UiEvent::Opened(user)) => {
                state.tracker.advance(now);
                state.show(owner, user, Surface::Profile);
            }
            (tag, UiEvent::Dismissed) if state.view.as_ref().is_some_and(|view| view.tag == tag) => state.close_view(),
            _ => {}
        });
    }

    fn menu_action_visible(tag: u32, target: MenuTarget, user: u64) -> bool {
        if tag != USER_MENU || !matches!(target, MenuTarget::User) {
            return false;
        }
        let account = current_account();
        let now = host::now();
        STATE.with_borrow_mut(|state| {
            state.menu_offer = MenuOffer::for_user(&state.tracker, account, user, now);
            state.menu_offer.is_some()
        })
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, user: u64) {
        if tag != USER_MENU || child.is_some() || !matches!(target, MenuTarget::User) {
            return;
        }
        update(|state, owner, now| {
            if !state.menu_offer.take().is_some_and(|offer| offer.accepts(owner, user)) {
                return;
            }
            state.tracker.advance(now);
            state.show(owner, user, Surface::UserMenu);
        });
    }

    async fn deferred(tag: u32, id: u64) {
        if tag == VIEW_TICK {
            loop {
                host::sleep(1_000).await;
                let mut opened = false;
                update(|state, owner, now| {
                    opened = state.view.as_ref().is_some_and(|view| active_tick(id, view.tag, view.owner, owner));
                    if opened {
                        state.tracker.advance(now);
                        state.refresh_view();
                    }
                });
                if !opened {
                    return;
                }
            }
        }
        if tag != TICK { return; }
        loop {
            update(|state, _, now| {
                state.tracker.advance(now);
                state.refresh_view();
                if now < state.last_save || now - state.last_save >= u64::from(SAVE_INTERVAL) {
                    state.save();
                    state.last_save = now;
                }
            });
            host::sleep(SAVE_INTERVAL).await;
        }
    }
}
    };
}

#[cfg(not(feature = "local-voice-intent"))]
define_voice_stats!();

#[cfg(feature = "local-voice-intent")]
define_voice_stats! {
    fn voice_join_requested(tag: u32, channel: u64) -> exports::sunbird::plugin::voice_join_handler::Verdict {
        if tag == JOIN_REQUEST && let Some(owner) = current_account() {
            let now = host::now();
            STATE.with_borrow_mut(|state| state.tracker.requested_join(owner, channel, now));
        }
        exports::sunbird::plugin::voice_join_handler::Verdict::Keep
    }
}
