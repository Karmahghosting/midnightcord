/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{cell::RefCell, collections::hash_map::DefaultHasher, hash::{Hash, Hasher}};

use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::{Kind, Value},
    storage,
    types::Place,
    ui::{Component, Mounted, Node, ProfileTab, Text, TextStyle, add_profile_tab},
};
use sunbird_sdk::Event;

use crate::stats::{Location, MAX_STORAGE_BYTES, MAX_TOTALS, Room, Totals, Tracker, Update, format_seconds, is_id};

const READY: u32 = 1;
const VOICE: u32 = 2;
const BATCH: u32 = 3;
const PROFILE: u32 = 4;
const TICK: u32 = 5;
const FIRST_PROFILE_VIEW: u32 = 10;
const SAVE_INTERVAL: u32 = 30_000;
const MAX_BATCH: usize = 256;
const INACTIVE: &str = "Aucune durée observée sur cet appareil.";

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
    view: Option<View>,
    next_view: u32,
    subscriptions: Vec<Subscription>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State {
        tracker: Tracker::new(None, Totals::default()),
        can_save: false,
        last_save: 0,
        tab: None,
        view: None,
        next_view: FIRST_PROFILE_VIEW,
        subscriptions: Vec::new(),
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
        self.save();
        let totals = current.and_then(read_totals);
        self.can_save = totals.is_some();
        self.last_save = now;
        self.tracker = Tracker::new(current, totals.unwrap_or_default());
    }

    fn show(&mut self, owner: u64, user: u64) {
        self.close_view();
        if owner == user || !is_id(user) || current_account() != Some(owner) { return; }
        let Some(tab) = self.tab.as_ref() else { return };
        let seconds = self.tracker.seconds(owner, user);
        let tag = self.next_view;
        self.next_view = tag.checked_add(1).unwrap_or(FIRST_PROFILE_VIEW);
        let Ok(node) = Node::create(tag, &text(voice_duration(seconds))) else { return };
        if let Ok(mount) = tab.show(user, &node) {
            self.view = Some(View { tag, owner, user, seconds, node, _mount: mount });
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
    // Same conservative device gate as VoiceChannelLog. No session identifier is stored to disk.
    let mut tag = DefaultHasher::new();
    session.hash(&mut tag);
    Some(tag.finish())
}

fn id(payload: &Value, field: &str) -> Option<u64> {
    payload.get(field)?.unsigned().filter(|&id| is_id(id))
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
        let tab = add_profile_tab(PROFILE, "Temps vocal", 0).map_err(|error| error.name().to_owned())?;
        let mut subscriptions = vec![subscribe(READY, Event::Ready.name(), scope)?, subscribe(VOICE, Event::VoiceStateUpdate.name(), scope)?];
        if let Ok(batch) = subscribe(BATCH, Event::VoiceStateUpdateBatch.name(), scope) { subscriptions.push(batch); }
        STATE.with_borrow_mut(|state| {
            state.tab = Some(tab);
            state.subscriptions = subscriptions;
            state.select_account(current_account(), host::now());
        });
        host::defer(TICK, 1);
        Ok(())
    }

    async fn account_switched(_user: u64) {
        update(|_, _, _| {});
    }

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
            }
            state.refresh_view();
        });
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        update(|state, owner, now| match (tag, event) {
            (PROFILE, UiEvent::Opened(user)) => {
                state.tracker.advance(now);
                state.show(owner, user);
            }
            (tag, UiEvent::Dismissed) if state.view.as_ref().is_some_and(|view| view.tag == tag) => state.close_view(),
            _ => {}
        });
    }

    async fn deferred(tag: u32, _id: u64) {
        if tag != TICK { return; }
        loop {
            let mut wait = SAVE_INTERVAL;
            update(|state, _, now| {
                state.tracker.advance(now);
                state.refresh_view();
                if now < state.last_save || now - state.last_save >= u64::from(SAVE_INTERVAL) {
                    state.save();
                    state.last_save = now;
                }
                if state.view.is_some() { wait = 1_000; }
            });
            host::sleep(wait).await;
        }
    }
}
