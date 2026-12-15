/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::ui_handler::Event;
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, online_friends, subscribe},
    host::{current_user, defer, sleep},
    stores::{Cell, sql},
    types::Place,
    ui::{Button, ButtonStyle, Component, Mounted, Node, UiError, mount},
};
use sunbird_sdk::{Event as Gateway, Slot};

const PRESS: u32 = 1;
const GATEWAY: u32 = 2;
const REFRESH: u32 = 3;
const POLL: u32 = 4;
const INTERVAL: u32 = 30_000;
const COUNT: &str = include_str!("count.sql");

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "showServerListIndicators", title = "Afficher les compteurs sous Accueil", default = true)]
    enabled: bool,
    #[setting(key = "mode", title = "Compteurs dans la liste des serveurs", default = Mode::Friends)]
    mode: Mode,
    #[setting(key = "useCompact", title = "Affichage compact", default = false)]
    compact: bool,
}

struct Indicator {
    node: Node,
    _mount: Mounted,
    label: String,
}

impl Indicator {
    fn button(label: String) -> Component {
        Component::Button(Button { label, icon: None, style: ButtonStyle::Ghost, active: false, disabled: false })
    }

    fn show(label: String) -> Result<Self, UiError> {
        let node = Node::create(PRESS, &Self::button(label.clone()))?;
        let mount = mount(Slot::ServerList.name(), &node)?;
        Ok(Self { node, _mount: mount, label })
    }

    fn set_label(&mut self, label: String) {
        if label != self.label && self.node.update(&Self::button(label.clone())).is_ok() { self.label = label; }
    }
}

#[derive(Default)]
struct State {
    subscriptions: Vec<Subscription>,
    presence: PresenceScope,
    indicator: Option<Indicator>,
    epoch: u64,
    pending: bool,
    refreshing: bool,
    polling: bool,
}

impl State {
    fn invalidate(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.indicator = None;
    }

    fn refresh(&mut self) {
        self.pending = true;
        if !self.refreshing {
            self.refreshing = true;
            defer(REFRESH, 0);
        }
    }

    fn options(&mut self, enabled: bool) {
        self.invalidate();
        if !enabled { return; }
        self.refresh();
        if !self.polling {
            self.polling = true;
            defer(POLL, 0);
        }
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

async fn refresh(epoch: u64) {
    let options = Options::load();
    let Some(account) = current_user().filter(|&id| options.enabled && id != 0) else {
        STATE.with_borrow_mut(|state| state.indicator = None);
        return;
    };
    let id = account.to_string();
    let count_mode = if options.mode.servers() { "servers" } else { "friends" };
    let observed = sql(COUNT.to_owned(), vec![id.clone(), count_mode.to_owned()]).await.ok();
    if current_user() != Some(account) { return; }
    let rows = observed.as_ref().map(|value| value.rows.as_slice());
    STATE.with_borrow_mut(|state| {
        if state.epoch != epoch { return; }
        let Some([Cell::Text(owner), count]) = rows.and_then(|rows| match rows { [row] => Some(row.as_slice()), _ => None }) else {
            state.indicator = None;
            return;
        };
        if owner != &id {
            state.indicator = None;
            return;
        }
        let servers = match count { Cell::Integer(value) => u32::try_from(*value).ok(), _ => None };
        let online = (options.mode.friends() && state.presence.witnessed(account)).then(online_friends).flatten();
        let label = options.mode.label(online, servers, options.compact);
        if let Some(indicator) = &mut state.indicator { indicator.set_label(label); }
        else { state.indicator = Indicator::show(label).ok(); }
    });
}

struct MidnightcordServerListIndicators;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Affiche les compteurs d’amis en ligne et de serveurs sous Accueil.",
    author: "Midnightcord, port de ServerListIndicators par Rini",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordServerListIndicators {
    async fn init() -> Result<(), String> {
        let all = Filter { channel: None, guild: None, author: None };
        let subscriptions = [Gateway::Ready, Gateway::ReadySupplemental].into_iter()
            .filter_map(|event| subscribe(GATEWAY, event.name(), all).ok()).collect();
        STATE.with_borrow_mut(|state| {
            state.subscriptions = subscriptions;
            state.options(Options::load().enabled);
        });
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        STATE.with_borrow_mut(|state| state.options(options.enabled));
    }

    async fn account_switched(user: u64) {
        STATE.with_borrow_mut(|state| {
            state.presence.switch(user);
            state.options(Options::load().enabled);
        });
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if tag != GATEWAY { return; }
        STATE.with_borrow_mut(|state| {
            match payload.event().as_str() {
                "READY" => {
                    state.presence.ready(payload.json().get("user").and_then(|user| user.get("id")).and_then(|id| id.unsigned()));
                    state.invalidate();
                }
                "READY_SUPPLEMENTAL" => state.presence.supplement(current_user()),
                _ => return,
            }
            if Options::load().enabled { state.refresh(); }
        });
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        if tag == PRESS && Options::load().enabled && matches!(event, Event::Press) {
            STATE.with_borrow_mut(State::refresh);
        }
    }

    async fn deferred(tag: u32, _id: u64) {
        if tag == POLL {
            while Options::load().enabled {
                sleep(INTERVAL).await;
                if Options::load().enabled { STATE.with_borrow_mut(State::refresh); }
            }
            STATE.with_borrow_mut(|state| state.polling = false);
        } else if tag == REFRESH {
            while let Some(epoch) = STATE.with_borrow_mut(|state| {
                if std::mem::take(&mut state.pending) { Some(state.epoch) }
                else { state.refreshing = false; None }
            }) {
                refresh(epoch).await;
            }
        }
    }
}
