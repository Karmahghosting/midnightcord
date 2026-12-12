/*
 * Midnightcord port of VoiceChannelLog by Sqaaakoi, thororen and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::{
    cell::RefCell,
    collections::{BTreeSet, hash_map::DefaultHasher},
    fmt::Write,
    hash::{Hash, Hasher},
};
use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use crate::blocked_users::{BlockedUsers, Scope, decode_rows};
use crate::journal::{Action, Entry, Filters, Flags, Journal, Location, Room, SelfMuteFlags};
use crate::soundboard::{EFFECT_EVENT, SoundboardFeed, soundboard_sender};
use crate::voice_batch::{BatchValue, VoiceBatchFeed, read_batch};
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::{Kind, Value},
    stores::{Cell, sql},
    types::Place,
    ui::{
        Action as MenuHandle, Button, ButtonStyle, Choice, Component, MenuAction, MenuTarget, Mounted,
        Node, Panel, PanelButton, UiError, UserPanel, add_menu_action, add_user_panel, mount, toast,
    },
};
use sunbird_sdk::{Event, Slot};

const READY: u32 = 1;
const VOICE: u32 = 2;
const MENU: u32 = 3;
const HEADER: u32 = 4;
const RELATIONSHIP_CHANGE: u32 = 5;
const READ_BLOCKED: u32 = 1;
const FIRST_PANEL_TAG: u32 = 10;
const PAGE_SIZE: usize = 3;

const RECENT: u32 = 0;
const OLDER: u32 = 1;
const CLOSE: u32 = 2;
const PANEL_TAG_COUNT: u32 = 3;

const BLOCKED_SQL: &str = include_str!("blocked_users.sql");

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "logJoinLeave", title = "Arrivées et départs observés", default = true)]
    log_join_leave: bool,
    #[setting(
        key = "logSoundboard",
        title = "Sons du soundboard",
        description = "Journalise les sons dans ton appel si Sunbird reçoit ces événements.",
        default = true
    )]
    log_soundboard: bool,
    #[setting(key = "logMuteDeafen", title = "Micro et son coupés (client et serveur)", default = true)]
    log_mute_deafen: bool,
    #[setting(key = "logVideo", title = "Caméras", default = true)]
    log_video: bool,
    #[setting(key = "logStream", title = "Partages d’écran", default = true)]
    log_stream: bool,
    #[setting(
        key = "ignoreBlockedUsers",
        title = "Ignorer les utilisateurs bloqués",
        description = "Vérifie le cache du compte actif avant de consigner les autres participants.",
        default = false
    )]
    ignore_blocked_users: bool,
}

impl From<Options> for Filters {
    fn from(value: Options) -> Self {
        Self {
            join_leave: value.log_join_leave,
            soundboard: value.log_soundboard,
            mute_deafen: value.log_mute_deafen,
            video: value.log_video,
            stream: value.log_stream,
        }
    }
}

struct LogPanel {
    first_tag: u32,
    account: u64,
    room: Room,
    index: usize,
    revision: u64,
    blocked_ready: bool,
    handle: UserPanel,
}

#[derive(Default)]
struct State {
    subscriptions: Vec<Subscription>,
    soundboard: SoundboardFeed<Subscription>,
    voice_batch: VoiceBatchFeed<Subscription>,
    menu: Option<MenuHandle>,
    header: Option<Mounted>,
    tried_header: bool,
    panel: Option<LogPanel>,
    next_panel_tag: u32,
    journal: Journal,
    filters: Option<Filters>,
    ignore_blocked: bool,
    relationship_events: bool,
    blocked: BlockedUsers,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

impl State {
    fn set_options(&mut self, account: Option<u64>, options: Options) {
        if self.ignore_blocked != options.ignore_blocked_users {
            self.ignore_blocked = options.ignore_blocked_users;
            if self.ignore_blocked {
                self.journal.retain_people(|user| Some(user) == account);
            }
        }
        self.filters = Some(options.into());
    }

    fn blocked_ready(&self) -> bool {
        !self.ignore_blocked || self.blocked.available()
    }

    fn allows_peer(&self, account: u64, room: Room, user: u64) -> bool {
        !self.ignore_blocked || self.blocked.allows(Scope { account, room }, user)
    }
    fn close_panel(&mut self) {
        if let Some(panel) = self.panel.take() {
            panel.handle.update(None);
        }
    }

    fn refresh(&mut self, account: Option<u64>) {
        let room = self.journal.room(account);
        let scope = account.zip(room).filter(|_| self.ignore_blocked && self.relationship_events)
            .map(|(account, room)| Scope { account, room });
        if let Some(ticket) = self.blocked.set_scope(scope) {
            host::defer(READ_BLOCKED, ticket);
        }
        // A batch can carry its guild on the envelope or on each row.
        self.voice_batch.update(account.zip(room), self.filters.is_some(), |tag, _| {
            let scope = Filter { channel: None, guild: None, author: None };
            subscribe(tag, Event::VoiceStateUpdateBatch.name(), scope).ok()
        });
        self.soundboard.update(account.zip(room), self.filters.is_some_and(|filters| filters.soundboard), |tag, room| {
            subscribe(tag, EFFECT_EVENT, Filter { channel: Some(room.channel), guild: room.guild, author: None }).ok()
        });
        let Some(room) = room else {
            self.close_panel();
            self.header = None;
            self.tried_header = false;
            return;
        };
        if self.panel.as_ref().is_some_and(|panel| panel.room != room || Some(panel.account) != account) {
            self.close_panel();
        }
        if !self.tried_header {
            self.tried_header = true;
            self.header = Node::create(HEADER, &Component::Button(Button {
                label: "Journal vocal".to_owned(),
                icon: None,
                style: ButtonStyle::Ghost,
                active: false,
                disabled: false,
            })).and_then(|node| mount(Slot::HeaderActions.name(), &node)).ok();
        }
        let revision = self.journal.revision();
        let blocked_ready = self.blocked_ready();
        if let Some(panel) = &mut self.panel && (panel.revision != revision || panel.blocked_ready != blocked_ready) {
            panel.index = panel.index.min(last_page(&self.journal));
            panel.handle.update(Some(&render_log(&self.journal, panel.index, panel.first_tag, blocked_ready)));
            panel.revision = revision;
            panel.blocked_ready = blocked_ready;
        }
    }

    fn open(&mut self, account: u64, room: Room) -> Result<(), UiError> {
        self.close_panel();
        let first_tag = self.next_panel_tag.max(FIRST_PANEL_TAG);
        self.next_panel_tag = first_tag.checked_add(PANEL_TAG_COUNT).unwrap_or(FIRST_PANEL_TAG);
        let blocked_ready = self.blocked_ready();
        let handle = add_user_panel(Some(&render_log(&self.journal, 0, first_tag, blocked_ready)))?;
        self.panel = Some(LogPanel {
            first_tag, account, room, index: 0, revision: self.journal.revision(), blocked_ready, handle,
        });
        Ok(())
    }

    fn panel_press(&mut self, account: Option<u64>, tag: u32) {
        let Some(panel) = &mut self.panel else { return };
        if account != Some(panel.account) || self.journal.room(account) != Some(panel.room) {
            return;
        }
        let index = match tag.checked_sub(panel.first_tag) {
            Some(RECENT) => panel.index.saturating_sub(1),
            Some(OLDER) => (panel.index + 1).min(last_page(&self.journal)),
            Some(CLOSE) => return self.close_panel(),
            _ => return,
        };
        if index != panel.index {
            panel.index = index;
            panel.handle.update(Some(&render_log(&self.journal, index, panel.first_tag, panel.blocked_ready)));
        }
    }
}

fn last_page(journal: &Journal) -> usize {
    journal.entries().count().saturating_sub(1) / PAGE_SIZE
}

fn write_entry(text: &mut String, entry: &Entry) {
    let seconds = entry.elapsed_ms / 1_000;
    let time = if seconds < 60_000 { format!("{:02}:{:02}", seconds / 60, seconds % 60) } else { "999m+".to_owned() };
    let name = match &entry.name {
        Some(name) => {
            let mut chars = name.chars();
            let mut short: String = chars.by_ref().take(11).collect();
            if let Some(last) = chars.next() {
                short.push(if chars.next().is_some() { '…' } else { last });
            }
            short
        }
        None => format!("Membre {:04}", entry.user % 10_000),
    };
    let action = match entry.action {
        Action::Joined => "Arrivée",
        Action::Left => "Départ",
        Action::MovedOut => "Changement de salon",
        Action::Muted(true) => "Micro coupé côté serveur",
        Action::Muted(false) => "Micro rétabli côté serveur",
        Action::Deafened(true) => "Son coupé côté serveur",
        Action::Deafened(false) => "Son rétabli côté serveur",
        Action::SelfMuted(true) => "Micro coupé côté client",
        Action::SelfMuted(false) => "Micro rétabli côté client",
        Action::SelfDeafened(true) => "Son coupé côté client",
        Action::SelfDeafened(false) => "Son rétabli côté client",
        Action::Video(true) => "Caméra lancée",
        Action::Video(false) => "Caméra arrêtée",
        Action::Stream(true) => "Partage lancé",
        Action::Stream(false) => "Partage arrêté",
        Action::Soundboard => "Son du soundboard",
    };
    if !text.is_empty() { text.push('\n'); }
    let _ = write!(text, "{time} {name} · {action}");
}

fn render_log(journal: &Journal, index: usize, first_tag: u32, blocked_ready: bool) -> Panel {
    let last = last_page(journal);
    let mut subtitle = String::new();
    for entry in journal.entries().rev().skip(index * PAGE_SIZE).take(PAGE_SIZE) {
        write_entry(&mut subtitle, entry);
    }
    if !blocked_ready {
        if !subtitle.is_empty() { subtitle.push('\n'); }
        subtitle.push_str("Liste de blocage en cours de vérification ou indisponible.");
    } else if subtitle.is_empty() {
        subtitle = "Aucun événement confirmé".to_owned();
    }
    let mut buttons = Vec::new();
    let button = |action, label: &str| PanelButton { tag: first_tag + action, label: label.to_owned(), icon: None, active: false };
    if index > 0 { buttons.push(button(RECENT, "Récent")); }
    if index < last { buttons.push(button(OLDER, "Ancien")); }
    buttons.push(button(CLOSE, "Fermer"));
    Panel {
        image: None,
        title: format!("Journal vocal · {}/{}", index + 1, last + 1),
        subtitle,
        progress: None,
        buttons,
    }
}

fn current_account() -> Option<u64> {
    host::current_user().filter(|&id| id != 0)
}

fn field_id(payload: &Value, field: &str) -> Option<u64> {
    payload.get(field)?.unsigned().filter(|&id| id != 0)
}

impl BatchValue for Value {
    fn array_items(&self) -> Option<Vec<Self>> {
        (self.kind() == Kind::Array).then(|| self.items())
    }

    fn field(&self, key: &str) -> Option<Self> {
        self.get(key)
    }

    fn id(&self) -> Option<u64> {
        self.unsigned().filter(|&id| id != 0)
    }

    fn is_null(&self) -> bool {
        self.kind() == Kind::Null
    }
}

fn device_tag(payload: &Value) -> Option<u64> {
    let value = payload.get("session_id")?.text()?;
    if value.is_empty() || value.len() > 128 || value.chars().any(char::is_control) { return None; }
    // Require a matching tag on READY and the local member's update before observing.
    // The WIT API does not guarantee both values are present or correspond on every build.
    let mut tag = DefaultHasher::new();
    value.hash(&mut tag);
    Some(tag.finish())
}

fn read_location(payload: &Value) -> Option<Location> {
    let guild = match payload.get("guild_id") {
        Some(value) if value.kind() != Kind::Null => Some(value.unsigned().filter(|&id| id != 0)?),
        _ => None,
    };
    let channel = payload.get("channel_id")?;
    if channel.kind() == Kind::Null { return Some(Location::Left(guild)); }
    Some(Location::Joined(Room { channel: channel.unsigned().filter(|&id| id != 0)?, guild }))
}

fn flag(payload: &Value, name: &str) -> Option<bool> {
    payload.get(name).and_then(|value| value.boolean())
}

fn read_self_mute(payload: &Value) -> SelfMuteFlags {
    SelfMuteFlags { muted: flag(payload, "self_mute"), deafened: flag(payload, "self_deaf") }
}

fn read_flags(payload: &Value) -> Flags {
    Flags {
        muted: flag(payload, "mute"),
        deafened: flag(payload, "deaf"),
        video: flag(payload, "self_video"),
        stream: flag(payload, "self_stream"),
        self_mute: read_self_mute(payload),
    }
}

fn member_name(payload: &Value) -> Option<String> {
    let member = payload.get("member")?;
    let text = |value: &Value, field| value.get(field).and_then(|text| text.text());
    let user = member.get("user");
    let raw = text(&member, "nick").or_else(|| {
        let user = user.as_ref()?;
        text(user, "global_name").or_else(|| text(user, "username"))
    })?;
    let clean: String = raw.chars()
        .filter(|character| !character.is_control() && !matches!(*character,
            '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .take(64)
        .collect();
    (!clean.trim().is_empty()).then_some(clean)
}

fn observe_peer(
    journal: &mut Journal,
    room: Room,
    user: u64,
    location: Location,
    voice: &Value,
    now: u64,
    filters: Filters,
) {
    if !journal.observes(user, location) {
        return;
    }
    let (name, flags) = match location {
        Location::Joined(joined) if joined == room => (member_name(voice), read_flags(voice)),
        _ => (None, Flags::default()),
    };
    journal.observe(user, location, flags, name, now, filters);
}

fn observe_batch(
    state: &mut State,
    account: u64,
    room: Room,
    payload: &Payload,
    now: u64,
    filters: Filters,
) {
    let Some(rows) = read_batch(payload.json(), room) else {
        return;
    };
    // Apply a verified local exit first, before accepting any peer rows in the same batch.
    for row in rows.iter().filter(|row| row.user == account) {
        if let Some(device) = device_tag(&row.value)
            && state.journal.end_on_batch_transition(account, device, row.location, now)
        {
            return;
        }
    }
    for row in rows.iter().filter(|row| row.user != account) {
        if state.allows_peer(account, room, row.user) {
            observe_peer(&mut state.journal, room, row.user, row.location, &row.value, now, filters);
        }
    }
}

async fn load_blocked(account: u64) -> Option<BTreeSet<u64>> {
    let rows = sql(BLOCKED_SQL.to_owned(), vec![account.to_string()]).await.ok()?;
    decode_rows(account, rows.rows.iter().map(|row| match row.as_slice() {
        [Cell::Text(kind), Cell::Text(id)] => Some((kind.as_str(), id.as_str())),
        _ => None,
    }))
}

fn update(change: impl FnOnce(&mut State, Option<u64>)) {
    let account = current_account();
    STATE.with_borrow_mut(|state| {
        state.journal.set_account(account);
        change(state, account);
        state.refresh(account);
    });
}

fn open_log(channel: Option<u64>) {
    update(|state, account| {
        if let Some((account, room)) = account.zip(state.journal.room(account))
            && channel.is_none_or(|channel| channel == room.channel)
            && state.open(account, room).is_err()
        {
            toast("Impossible d’afficher le journal vocal sur cette version de Sunbird.");
        }
    });
}

struct MidnightcordVoiceChannelLog;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [gateway],
    enabled: false,
    description: "Journal des changements observés pendant ton appel vocal",
    author: "Midnightcord, port de VoiceChannelLog par Sqaaakoi, thororen et contributeurs",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordVoiceChannelLog {
    async fn init() -> Result<(), String> {
        let scope = Filter { channel: None, guild: None, author: None };
        let mut subscriptions = vec![
            subscribe(READY, Event::Ready.name(), scope)?,
            subscribe(VOICE, Event::VoiceStateUpdate.name(), scope)?,
        ];
        subscriptions.extend([Event::RelationshipAdd, Event::RelationshipUpdate, Event::RelationshipRemove]
            .into_iter().filter_map(|event| subscribe(RELATIONSHIP_CHANGE, event.name(), scope).ok()));
        let relationship_events = subscriptions.len() == 5;
        let action = MenuAction {
            row: Choice { label: "Journal vocal".to_owned(), icon: None, danger: false },
            priority: 0,
            conditional: true,
            children: Vec::new(),
        };
        update(|state, account| {
            state.subscriptions = subscriptions;
            state.relationship_events = relationship_events;
            state.menu = add_menu_action(MENU, MenuTarget::Channel, &action).ok();
            state.set_options(account, Options::load());
        });
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        update(|state, account| state.set_options(account, options));
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        update(|state, account| {
            let Some(account) = account else { return };
            if tag == READY {
                let ready = payload.json();
                if ready.get("user").and_then(|user| field_id(&user, "id")) == Some(account)
                    && let Some(device) = device_tag(&ready)
                {
                    state.journal.ready(account, device);
                }
            } else if tag == VOICE {
                let voice = payload.json();
                let (Some(user), Some(location)) = (field_id(&voice, "user_id"), read_location(&voice)) else { return };
                let now = host::now();
                if user == account {
                    if let Some(device) = device_tag(&voice) {
                        let record_arrival = state.filters.is_some_and(|filters| filters.join_leave);
                        state.journal.own_state(account, device, location, now, record_arrival);
                        if let (Location::Joined(room), Some(filters)) = (location, state.filters) {
                            state.journal.observe_own_mute(account, device, room, read_self_mute(&voice), now, filters);
                        }
                    }
                } else if let (Some(room), Some(filters)) = (state.journal.room(Some(account)), state.filters)
                    && state.allows_peer(account, room, user)
                {
                    observe_peer(&mut state.journal, room, user, location, &voice, now, filters);
                }
            } else if tag == RELATIONSHIP_CHANGE && state.ignore_blocked && state.journal.room(Some(account)).is_some() {
                let relation = payload.json();
                let user = field_id(&relation, "id").filter(|&user| user != account);
                let kind = relation.get("type").and_then(|kind| kind.unsigned());
                let possible_block = payload.event() != Event::RelationshipRemove.name()
                    && kind.is_none_or(|kind| kind == 2);
                if let Some(ticket) = state.blocked.changed(possible_block, user) {
                    host::defer(READ_BLOCKED, ticket);
                }
                if possible_block {
                    if let Some(user) = user.filter(|_| state.blocked_ready()) {
                        state.journal.retain_people(|person| person != user);
                    } else {
                        state.journal.retain_people(|person| person == account);
                    }
                }
            } else if let (Some(room), Some(filters)) = (state.journal.room(Some(account)), state.filters) {
                if state.voice_batch.owns(tag, account, room) && payload.event() == Event::VoiceStateUpdateBatch.name() {
                    observe_batch(state, account, room, payload, host::now(), filters);
                } else if state.soundboard.owns(tag, account, room) && payload.event() == EFFECT_EVENT {
                    let effect = payload.json();
                    if let Some(user) = soundboard_sender(
                        room,
                        field_id(&effect, "guild_id"),
                        field_id(&effect, "channel_id"),
                        field_id(&effect, "user_id"),
                        field_id(&effect, "sound_id"),
                    ) && state.allows_peer(account, room, user) {
                        state.journal.soundboard(account, room, user, host::now(), filters);
                    }
                }
            }
        });
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag != READ_BLOCKED { return; }
        let Some(scope) = STATE.with_borrow(|state| state.blocked.request(ticket)) else { return };
        if current_account() != Some(scope.account) { return; }
        let blocked = load_blocked(scope.account).await;
        update(|state, account| {
            if account != Some(scope.account) || state.journal.room(account) != Some(scope.room)
                || state.blocked.request(ticket) != Some(scope)
            {
                return;
            }
            if let Some(next) = state.blocked.complete(scope, ticket, blocked) {
                host::defer(READ_BLOCKED, next);
            } else {
                let filter = &state.blocked;
                state.journal.retain_people(|user| filter.allows(scope, user));
            }
        });
    }

    fn menu_action_visible(tag: u32, target: MenuTarget, channel: u64) -> bool {
        tag == MENU && matches!(target, MenuTarget::Channel)
            && STATE.with_borrow(|state| state.journal.room(current_account()).is_some_and(|room| room.channel == channel))
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, channel: u64) {
        if tag == MENU && child.is_none() && matches!(target, MenuTarget::Channel) {
            open_log(Some(channel));
        }
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        if matches!(event, UiEvent::Press) {
            if tag == HEADER {
                open_log(None);
            } else if tag >= FIRST_PANEL_TAG {
                update(|state, account| state.panel_press(account, tag));
            }
        }
    }

    async fn account_switched(_user: u64) {
        update(|state, _| state.journal.set_account(None));
    }
}
