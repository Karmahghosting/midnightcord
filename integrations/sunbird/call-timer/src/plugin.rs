/*
 * Midnightcord port of CallTimer for the Sunbird Rust SDK.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::cell::RefCell;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use exports::sunbird::plugin::ui_handler::Event as UiEvent;

use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::{Kind, Value},
    settings::{Kind as SettingKind, Select, Spec, SwitchSpec, Value as SettingValue, define, get},
    types::Place,
    ui::{
        Align, Component, Dialog, DialogSize, Mounted, Node, Panel, Scroll, Space, Stack,
        Text, TextStyle, UiError, UserPanel, add_user_panel, current_place, open_dialog, toast,
    },
};
use sunbird_sdk::Event;
use crate::participants::{Participants, participant_name};
use crate::private_call::{CallValue, own_call_state, private_channel};
use crate::timer::{CallScope, CallTimer, Location, VoiceUpdate, format_time};

const READY: u32 = 0;
const VOICE: u32 = 1;
const TICK: u32 = 2;
const PRIVATE_START: u32 = 4;
const PRIVATE_END: u32 = 5;
const OPEN_KEY: &str = "openCallTimers";
const FORMAT_KEY: &str = "format";
const FIRST_DIALOG_TAG: u32 = 10;
const DIALOG_TITLE: &str = "Chronos de l’appel";
#[cfg(feature = "local-voice-intent")]
const JOIN_REQUEST: u32 = 3;

#[derive(Clone, Copy, sunbird_sdk::Choice)]
enum DurationFormat {
    #[choice(value = "stopwatch", label = "01:23:45")]
    Stopwatch,
    #[choice(value = "human", label = "1h 23m 45s")]
    Human,
}

struct Switch {
    key: &'static str,
    title: &'static str,
    default: bool,
}

impl Switch {
    fn spec(&self) -> Spec {
        Spec {
            key: self.key.to_owned(), title: self.title.to_owned(), description: None,
            kind: SettingKind::Switch(SwitchSpec { default: self.default, holds: None }),
        }
    }

    fn load(&self) -> bool {
        match get(self.key) {
            SettingValue::Switch(on) => on,
            _ => self.default,
        }
    }
}

const ENABLED: Switch = Switch { key: "enabled", title: "Afficher mon compteur vocal", default: false };
const SECONDS: Switch = Switch { key: "showSeconds", title: "Afficher les secondes", default: true };
const ALL_TIMERS: Switch = Switch { key: "allCallTimers", title: "Chronométrer les participants de mon appel serveur", default: false };
const TRACK_SELF: Switch = Switch { key: "trackSelf", title: "Me montrer dans les chronos des participants", default: false };

struct Options {
    enabled: bool,
    format: DurationFormat,
    show_seconds: bool,
    all_timers: bool,
    track_self: bool,
}

impl Options {
    fn define() {
        define(&[
            ENABLED.spec(),
            Spec {
                key: FORMAT_KEY.to_owned(), title: "Format du compteur".to_owned(), description: None,
                kind: SettingKind::Select(Select {
                    options: DurationFormat::choices(),
                    default: DurationFormat::as_str(DurationFormat::Stopwatch).to_owned(),
                }),
            },
            SECONDS.spec(), ALL_TIMERS.spec(), TRACK_SELF.spec(),
            Spec {
                key: OPEN_KEY.to_owned(), title: "Voir les chronos de l’appel".to_owned(),
                description: Some("Affiche les durées des participants observés dans ton appel serveur.".to_owned()),
                kind: SettingKind::Button(None),
            },
        ]);
    }

    fn load() -> Self {
        let format = match get(FORMAT_KEY) {
            SettingValue::Text(value) => value.parse().unwrap_or(DurationFormat::Stopwatch),
            _ => DurationFormat::Stopwatch,
        };
        Self {
            enabled: ENABLED.load(), show_seconds: SECONDS.load(), format,
            all_timers: ALL_TIMERS.load(), track_self: TRACK_SELF.load(),
        }
    }

    fn format(&self, elapsed: u64) -> String {
        format_time(elapsed, matches!(self.format, DurationFormat::Human), self.show_seconds)
    }
}

struct CallDialog {
    _mounted: Mounted,
    scope: CallScope,
    tag: u32,
    text: Node,
    displayed: String,
}

fn dialog_text(value: String, style: TextStyle) -> Component {
    Component::Text(Text { value, style, color: None })
}

impl CallDialog {
    fn open(scope: CallScope, tag: u32, displayed: String) -> Result<Self, UiError> {
        let root = Node::create(tag, &Component::Column(Stack {
            gap: Space::Sm, align: Align::Stretch, wrap: false,
        }))?;
        root.insert(&Node::create(tag, &dialog_text(
            "Durées depuis la première observation dans cet appel.".to_owned(), TextStyle::Muted,
        ))?, None);
        let list = Node::create(tag, &Component::Scroll(Scroll { max_height: Some(360), columns: 1 }))?;
        let text = Node::create(tag, &dialog_text(displayed.clone(), TextStyle::Body))?;
        list.insert(&text, None);
        root.insert(&list, None);
        let mounted = open_dialog(&Dialog {
            title: DIALOG_TITLE.to_owned(), subtitle: None, size: DialogSize::Medium,
        }, &root, None)?;
        Ok(Self { _mounted: mounted, scope, tag, text, displayed })
    }

    fn update(&mut self, text: String) {
        if self.displayed != text && self.text.update(&dialog_text(text.clone(), TextStyle::Body)).is_ok() {
            self.displayed = text;
        }
    }
}

#[derive(Default)]
struct State {
    subscriptions: Vec<Subscription>,
    panel: Option<UserPanel>,
    timer: CallTimer,
    participants: Participants,
    options: Option<Options>,
    dialog: Option<CallDialog>,
    next_dialog_tag: u32,
    rendered: Option<String>,
    ticking: bool,
    _local_join: Option<Mounted>,
}

impl State {
    fn set_options(&mut self, options: Options) {
        self.timer.set_enabled(options.enabled || options.all_timers);
        self.options = Some(options);
    }

    fn draw(&mut self, elapsed: Option<u64>) {
        let Some(panel) = &self.panel else { return };
        let text = elapsed.zip(self.options.as_ref()).filter(|(_, options)| options.enabled)
            .map(|(elapsed, options)| options.format(elapsed));
        if self.rendered == text {
            return;
        }
        let row = text.as_ref().map(|text| Panel {
            image: None,
            title: "En vocal".into(),
            subtitle: text.clone(),
            progress: None,
            buttons: Vec::new(),
        });
        panel.update(row.as_ref());
        self.rendered = text;
    }

    fn participant_scope(&self) -> Option<CallScope> {
        self.timer.scope().filter(|scope| {
            scope.location.guild.is_some() && self.options.as_ref().is_some_and(|options| options.all_timers)
        })
    }

    fn participant_text(&self, scope: CallScope, now: u64) -> Option<String> {
        let options = self.options.as_ref()?;
        let rows = self.participants.rows(scope, now, options.track_self)?;
        if rows.is_empty() {
            return Some("Aucun participant observé pour le moment.".to_owned());
        }
        let text = rows.into_iter().map(|row| format!("{} · {}", row.name, options.format(row.elapsed_ms)))
            .collect::<Vec<_>>().join("\n");
        Some(text)
    }

    fn refresh(&mut self, now: u64) -> Option<u64> {
        let elapsed = self.timer.elapsed(now);
        self.draw(elapsed);
        let scope = self.participant_scope();
        self.participants.follow(scope);
        if self.dialog.as_ref().is_some_and(|dialog| scope != Some(dialog.scope)) {
            self.dialog = None;
        }
        if let Some(scope) = scope
            && self.dialog.is_some()
            && let Some(text) = self.participant_text(scope, now)
            && let Some(dialog) = &mut self.dialog
        {
            dialog.update(text);
        }
        let visible = self.dialog.is_some()
            || (self.panel.is_some() && self.options.as_ref().is_some_and(|options| options.enabled));
        elapsed.filter(|_| visible)
    }

    fn open_dialog(&mut self, now: u64) {
        if !self.options.as_ref().is_some_and(|options| options.all_timers) {
            toast("Active d’abord le chronométrage des participants.");
            return;
        }
        let Some(scope) = self.participant_scope() else {
            toast("Aucun appel vocal serveur confirmé pour le compte actif.");
            return;
        };
        if self.dialog.as_ref().is_some_and(|dialog| dialog.scope == scope) {
            return;
        }
        self.participants.follow(Some(scope));
        let Some(text) = self.participant_text(scope, now) else { return };
        let tag = self.next_dialog_tag.max(FIRST_DIALOG_TAG);
        let Some(next) = tag.checked_add(1) else { return };
        self.next_dialog_tag = next;
        match CallDialog::open(scope, tag, text) {
            Ok(dialog) => self.dialog = Some(dialog),
            Err(_) => toast("Impossible d’afficher les chronos sur cette version de Sunbird."),
        }
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

fn current_account() -> Option<u64> {
    host::current_user().filter(|&id| id != 0)
}

impl CallValue for Value {
    fn field(&self, key: &str) -> Option<Self> { self.get(key) }
    fn id(&self) -> Option<u64> { self.unsigned() }
    fn states(&self) -> Option<Vec<Self>> { (self.kind() == Kind::Array).then(|| self.items()) }
    fn is_null(&self) -> bool { self.kind() == Kind::Null }
}

// Match the own READY device to its own voice event using an in-memory tag only.
fn device_tag(payload: &Value) -> Option<u64> {
    let device = payload.get("session_id")?.text()?;
    if device.is_empty() || device.len() > 128 || device.chars().any(char::is_control) {
        return None;
    }
    let mut tag = DefaultHasher::new();
    device.hash(&mut tag);
    Some(tag.finish())
}

fn read_voice_update(payload: &Value) -> Option<VoiceUpdate> {
    let channel = payload.get("channel_id")?;
    let guild = match payload.get("guild_id") {
        Some(value) if value.kind() != Kind::Null => Some(value.unsigned().filter(|&id| id != 0)?),
        _ => None,
    };
    if channel.kind() == Kind::Null {
        return Some(VoiceUpdate::Left { guild });
    }
    let channel = channel.unsigned().filter(|&id| id != 0)?;
    Some(VoiceUpdate::Joined(Location { channel, guild }))
}

fn peer_name(payload: &Value, id: u64) -> Option<String> {
    let member = payload.get("member")?;
    let user = member.get("user")?;
    if user.get("id")?.unsigned()? != id {
        return None;
    }
    member.get("nick").and_then(|value| value.text())
        .or_else(|| user.get("global_name").and_then(|value| value.text()))
        .or_else(|| user.get("username").and_then(|value| value.text()))
        .and_then(|name| participant_name(&name))
}

fn update_state(update: impl FnOnce(&mut State, Option<u64>, u64)) {
    let account = current_account();
    let now = host::now();
    let schedule = STATE.with_borrow_mut(|state| {
        state.timer.set_account(account);
        update(state, account, now);
        let elapsed = state.refresh(now);
        if elapsed.is_some() && !state.ticking {
            state.ticking = true;
            return true;
        }
        false
    });
    if schedule {
        host::defer(TICK, 1);
    }
}

struct MidnightcordCallTimer;

macro_rules! define_call_timer {
    ($($join_handler:tt)*) => {
#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    description: "Affiche la durée de ton appel et les chronos des participants observés.",
    author: "Midnightcord, port de CallTimer",
    version: "0.1.0",
)]
impl Plugin for MidnightcordCallTimer {
    async fn init() -> Result<(), String> {
        Options::define();
        let scope = Filter { channel: None, guild: None, author: None };
        let panel = add_user_panel(None).ok();
        #[cfg(feature = "local-voice-intent")]
        let local_join = sunbird::plugin::ui::hook_voice_join_requests(JOIN_REQUEST).ok();
        #[cfg(not(feature = "local-voice-intent"))]
        let local_join = None;
        let mut subscriptions = vec![
            subscribe(READY, Event::Ready.name(), scope)?,
            subscribe(VOICE, Event::VoiceStateUpdate.name(), scope)?,
        ];
        subscriptions.extend([
            (PRIVATE_START, Event::CallCreate),
            (PRIVATE_END, Event::CallDelete),
        ].into_iter().filter_map(|(tag, event)| subscribe(tag, event.name(), scope).ok()));
        update_state(|state, _, _| {
            state.subscriptions = subscriptions;
            state.panel = panel;
            state.timer.set_local_requests(local_join.is_some());
            state._local_join = local_join;
            state.set_options(Options::load());
        });
        Ok(())
    }

    async fn setting_changed(_key: String, _value: SettingValue) {
        update_state(|state, _, _| state.set_options(Options::load()));
    }

    async fn setting_pressed(key: String) {
        if key == OPEN_KEY {
            update_state(|state, _, now| state.open_dialog(now));
        }
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        if matches!(event, UiEvent::Dismissed) {
            update_state(|state, _, _| {
                if state.dialog.as_ref().is_some_and(|dialog| dialog.tag == tag) {
                    state.dialog = None;
                }
            });
        }
    }

    async fn account_switched(_user: u64) {
        update_state(|state, _, _| state.timer.set_account(None));
    }

    $($join_handler)*

    async fn gateway_event(tag: u32, payload: &Payload) {
        update_state(|state, account, now| {
            let Some(account) = account else { return };
            if tag == READY {
                let ready = payload.json();
                let user = ready.get("user").and_then(|user| user.get("id")).and_then(|id| id.unsigned());
                if user == Some(account) && let Some(device) = device_tag(&ready) {
                    state.timer.ready(account, device);
                }
            } else if tag == PRIVATE_END {
                if let Some(channel) = private_channel(&payload.json()) {
                    state.timer.end_private_call(account, channel);
                }
            } else if tag == PRIVATE_START
                && state.options.as_ref().is_some_and(|options| options.enabled || options.all_timers)
            {
                let place = current_place();
                if let Some(channel) = place.channel {
                    let location = Location { channel, guild: place.guild };
                    if let Some(own) = own_call_state(&payload.json(), account, location)
                        && let Some(device) = device_tag(&own)
                    {
                        state.timer.observe(account, device, VoiceUpdate::Joined(location), now);
                    }
                }
            } else if tag == VOICE && state.options.as_ref().is_some_and(|options| options.enabled || options.all_timers) {
                let voice = payload.json();
                let (Some(user), Some(device), Some(update)) = (
                    voice.get("user_id").and_then(|id| id.unsigned()), device_tag(&voice), read_voice_update(&voice),
                ) else { return };
                if user == account {
                    state.timer.observe(account, device, update, now);
                } else if let Some(scope) = state.participant_scope() {
                    let name = match update {
                        VoiceUpdate::Joined(location) if location == scope.location => peer_name(&voice, user),
                        _ => None,
                    };
                    state.participants.observe(scope, user, device, update, name, now);
                }
            }
        });
    }

    async fn deferred(tag: u32, _id: u64) {
        if tag != TICK {
            return;
        }
        loop {
            let account = current_account();
            let now = host::now();
            let wait = STATE.with_borrow_mut(|state| {
                state.timer.set_account(account);
                let elapsed = state.refresh(now);
                if elapsed.is_none() {
                    state.ticking = false;
                }
                elapsed.map(|ms| 1_000 - (ms % 1_000) as u32)
            });
            let Some(wait) = wait else { break };
            host::sleep(wait).await;
        }
    }
}
    };
}

#[cfg(not(feature = "local-voice-intent"))]
define_call_timer!();

#[cfg(feature = "local-voice-intent")]
define_call_timer! {
    fn voice_join_requested(tag: u32, channel: u64) -> exports::sunbird::plugin::voice_join_handler::Verdict {
        if tag == JOIN_REQUEST && let Some(account) = current_account() {
            let now = host::now();
            STATE.with_borrow_mut(|state| {
                state.timer.set_account(Some(account));
                state.timer.requested_join(account, channel, now);
            });
        }
        exports::sunbird::plugin::voice_join_handler::Verdict::Keep
    }
}
