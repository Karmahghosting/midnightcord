/*
 * Midnightcord port of CallTimer for the Sunbird Rust SDK.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::cell::RefCell;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::{Kind, Value},
    ui::{Mounted, Panel, UserPanel, add_user_panel},
};
use sunbird_sdk::Event;
use crate::timer::{CallTimer, Location, VoiceUpdate, format_time};

const READY: u32 = 0;
const VOICE: u32 = 1;
const TICK: u32 = 2;
#[cfg(feature = "local-voice-intent")]
const JOIN_REQUEST: u32 = 3;

#[derive(Clone, Copy, sunbird_sdk::Choice)]
enum DurationFormat {
    #[choice(value = "stopwatch", label = "01:23:45")]
    Stopwatch,
    #[choice(value = "human", label = "1h 23m 45s")]
    Human,
}

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "enabled", title = "Afficher mon compteur vocal", default = false)]
    enabled: bool,
    #[setting(key = "format", title = "Format du compteur", default = DurationFormat::Stopwatch)]
    format: DurationFormat,
    #[setting(key = "showSeconds", title = "Afficher les secondes", default = true)]
    show_seconds: bool,
}

#[derive(Default)]
struct State {
    subscriptions: Vec<Subscription>,
    panel: Option<UserPanel>,
    timer: CallTimer,
    options: Option<Options>,
    rendered: Option<String>,
    ticking: bool,
    _local_join: Option<Mounted>,
}

impl State {
    fn set_options(&mut self, options: Options) {
        self.timer.set_enabled(options.enabled);
        self.options = Some(options);
    }

    fn draw(&mut self, elapsed: Option<u64>) {
        let Some(panel) = &self.panel else { return };
        let text = elapsed.zip(self.options.as_ref()).map(|(elapsed, options)| {
            format_time(elapsed, matches!(options.format, DurationFormat::Human), options.show_seconds)
        });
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
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

fn current_account() -> Option<u64> {
    host::current_user().filter(|&id| id != 0)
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

fn update_state(update: impl FnOnce(&mut State, Option<u64>, u64)) {
    let account = current_account();
    let now = host::now();
    let schedule = STATE.with_borrow_mut(|state| {
        state.timer.set_account(account);
        update(state, account, now);
        let elapsed = state.timer.elapsed(now);
        state.draw(elapsed);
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
    description: "Affiche la durée de ton appel vocal dans le panneau du compte.",
    author: "Midnightcord, port de CallTimer",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordCallTimer {
    async fn init() -> Result<(), String> {
        let scope = Filter { channel: None, guild: None, author: None };
        let panel = add_user_panel(None)?;
        #[cfg(feature = "local-voice-intent")]
        let local_join = sunbird::plugin::ui::hook_voice_join_requests(JOIN_REQUEST).ok();
        #[cfg(not(feature = "local-voice-intent"))]
        let local_join = None;
        let subscriptions = vec![
            subscribe(READY, Event::Ready.name(), scope)?,
            subscribe(VOICE, Event::VoiceStateUpdate.name(), scope)?,
        ];
        update_state(|state, _, _| {
            state.subscriptions = subscriptions;
            state.panel = Some(panel);
            state.timer.set_local_requests(local_join.is_some());
            state._local_join = local_join;
            state.set_options(Options::load());
        });
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        update_state(|state, _, _| state.set_options(options));
    }

    async fn account_switched(_user: u64) {
        update_state(|_, _, _| {});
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
            } else if tag == VOICE && state.options.as_ref().is_some_and(|options| options.enabled) {
                let voice = payload.json();
                if voice.get("user_id").and_then(|id| id.unsigned()) == Some(account)
                    && let (Some(device), Some(update)) = (device_tag(&voice), read_voice_update(&voice))
                {
                    state.timer.observe(account, device, update, now);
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
                let elapsed = state.timer.elapsed(now);
                state.draw(elapsed);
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
