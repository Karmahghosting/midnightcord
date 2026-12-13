/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use crate::activity::{Activity, Typer};
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, now, sleep},
    log::{Level, write},
    stores::{Cell, sql},
    ui::{Button, ButtonStyle, Component, Mounted, Node, UiError, mount},
};
use sunbird_sdk::{Event, Slot};

const GATEWAY: u32 = 1;
const TICK: u32 = 2;
const MAX_CHECKS: usize = 8;
const PRIVATE_CHANNEL: &str = include_str!("private-channel.sql");

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "showHomeTyping", title = "Indicateur de saisie des messages privés sous Accueil", default = true)]
    enabled: bool,
}

struct Indicator {
    _mount: Mounted,
    _node: Node,
}

impl Indicator {
    fn show() -> Result<Self, UiError> {
        let node = Node::create(0, &Component::Button(Button {
            label: "Quelqu’un écrit en privé".to_owned(),
            icon: None,
            style: ButtonStyle::Ghost,
            active: false,
            disabled: true,
        }))?;
        let mount = mount(Slot::ServerList.name(), &node)?;
        Ok(Self { _mount: mount, _node: node })
    }
}

#[derive(Default)]
struct State {
    account: Option<u64>,
    subscriptions: Vec<Subscription>,
    checks: usize,
    activity: Activity,
    indicator: Option<Indicator>,
    next_timer: u64,
    timer: Option<(u64, u64)>,
}

impl State {
    fn reset(&mut self, account: Option<u64>) {
        self.account = account;
        self.activity.reset();
        self.indicator = None;
        self.timer = None;
    }

    fn set_account(&mut self, account: Option<u64>) {
        if self.account != account { self.reset(account); }
    }

    fn settings(&mut self, enabled: bool) -> Result<(), String> {
        self.reset(None);
        if !enabled {
            self.subscriptions.clear();
        } else if self.subscriptions.is_empty() {
            let filter = Filter { channel: None, guild: None, author: None };
            let typing = subscribe(GATEWAY, Event::TypingStart.name(), filter)
                .map_err(|error| error.name().to_owned())?;
            self.subscriptions.push(typing);
            for event in [Event::MessageCreate, Event::ChannelDelete, Event::ChannelUpdate] {
                if let Ok(sub) = subscribe(GATEWAY, event.name(), filter) { self.subscriptions.push(sub); }
            }
        }
        Ok(())
    }

    fn render(&mut self, time: u64) {
        self.activity.expire(time);
        let Some(expiration) = self.activity.next_expiration() else {
            self.indicator = None;
            self.timer = None;
            return;
        };
        if self.indicator.is_none() {
            self.indicator = Indicator::show().ok();
        }
        if self.indicator.is_some() && self.timer.is_none_or(|(_, scheduled)| expiration < scheduled) {
            let Some(timer) = self.next_timer.checked_add(1) else { return };
            self.next_timer = timer;
            self.timer = Some((timer, expiration));
            defer(TICK, timer);
        }
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

fn foreground() -> Option<u64> {
    Options::load().enabled.then(current_user).flatten().filter(|&id| id != 0)
}

struct MidnightcordHomeTyping;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [gateway],
    enabled: false,
    description: "Indique sous Accueil quand quelqu’un écrit dans une conversation privée du compte actif.",
    author: "Midnightcord, port de HomeTyping par Samwich",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordHomeTyping {
    async fn init() -> Result<(), String> {
        STATE.with_borrow_mut(|state| state.settings(Options::load().enabled))
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(error) = STATE.with_borrow_mut(|state| state.settings(options.enabled)) {
            write(Level::Warn, &format!("Indicateur Accueil indisponible : {error}"));
        }
    }

    async fn account_switched(_user: u64) {
        STATE.with_borrow_mut(|state| state.reset(None));
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if tag != GATEWAY || payload.guild().is_some() { return; }
        let account = foreground();
        STATE.with_borrow_mut(|state| state.set_account(account));
        let Some(account) = account else { return };

        match payload.event().as_str() {
            "TYPING_START" => {
                let Some(channel) = payload.channel() else { return };
                let json = payload.json();
                let Some(user) = json.get("user_id").and_then(|value| value.unsigned()) else { return };
                let Some(timestamp) = json.get("timestamp").and_then(|value| value.unsigned()) else { return };
                let check = STATE.with_borrow_mut(|state| {
                    if state.subscriptions.is_empty() || state.checks >= MAX_CHECKS { return None; }
                    let check = state.activity.begin(account, Typer { channel, user }, timestamp, now())?;
                    state.checks += 1;
                    Some(check)
                });
                let Some(check) = check else { return };
                let args = vec![account.to_string(), channel.to_string(), user.to_string()];
                let verified = sql(PRIVATE_CHANNEL.to_owned(), args).await.is_ok_and(|result| {
                    matches!(result.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)]))
                });
                let active = foreground();
                STATE.with_borrow_mut(|state| {
                    state.checks -= 1;
                    state.set_account(active);
                    if active == Some(account) {
                        let time = now();
                        state.activity.finish(check, verified, time);
                        state.render(time);
                    }
                });
            }
            "MESSAGE_CREATE" => {
                let (Some(channel), Some(user)) = (payload.channel(), payload.author()) else { return };
                STATE.with_borrow_mut(|state| {
                    state.activity.stop(Typer { channel, user });
                    state.render(now());
                });
            }
            "CHANNEL_UPDATE" | "CHANNEL_DELETE" => {
                let Some(channel) = payload.id().or_else(|| payload.channel()) else { return };
                STATE.with_borrow_mut(|state| {
                    state.activity.remove_channel(channel);
                    state.render(now());
                });
            }
            _ => {}
        }
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag != TICK { return; }
        let Some((_, expiration)) = STATE.with_borrow(|state| state.timer.filter(|&(id, _)| id == ticket)) else { return };
        let wait = expiration.saturating_sub(now()).min(10_000) as u32;
        if wait > 0 { sleep(wait).await; }
        let account = foreground();
        STATE.with_borrow_mut(|state| {
            if state.timer == Some((ticket, expiration)) {
                state.timer = None;
                state.set_account(account);
                state.render(now());
            }
        });
    }
}
