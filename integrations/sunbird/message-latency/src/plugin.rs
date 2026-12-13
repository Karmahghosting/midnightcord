/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::latency::{format_estimate, snowflake};
use sunbird::plugin::{
    host::{current_user, defer, sleep},
    stores::{Cell, sql},
    ui::{Decorator, Piece, Rendered, current_place, decorate},
};
use sunbird_sdk::Decoration;

const BADGE: u32 = 1;
const READ_CACHE: u32 = 2;
const MAX_PENDING: usize = 64;
const MAX_REMEMBERED: usize = 256;
const CACHE_RETRY_MS: u32 = 125;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "showDelay", title = "Afficher le délai d’envoi", default = true)]
    enabled: bool,
    #[setting(key = "latency", title = "Seuil du délai en secondes", default = 2.0)]
    latency: f64,
    #[setting(key = "detectDiscordKotlin", title = "Identifier les anciens clients Android", default = true)]
    detect_android: bool,
    #[setting(key = "showMillis", title = "Afficher les millisecondes", default = false)]
    show_millis: bool,
    #[setting(key = "ignoreSelf", title = "Masquer le délai de mes messages", default = false)]
    ignore_self: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Scope {
    account: u64,
    channel: u64,
    guild: Option<u64>,
}

impl Scope {
    fn foreground() -> Option<Self> {
        let account = current_user().filter(|&id| id != 0)?;
        let place = current_place();
        let channel = place.channel.filter(|&id| id != 0)?;
        (place.guild != Some(0) && current_user() == Some(account)).then_some(Self { account, channel, guild: place.guild })
    }
}

#[derive(Clone, Copy)]
struct Estimate {
    nonce: u64,
    author: u64,
}

#[derive(Default)]
struct State {
    decoration: Option<Decorator>,
    scope: Option<Scope>,
    next_ticket: u64,
    scheduled: Option<u64>,
    waiting: BTreeSet<u64>,
    remembered: BTreeMap<u64, Option<Estimate>>,
    order: VecDeque<u64>,
}

impl State {
    fn reset(&mut self, scope: Option<Scope>) {
        self.scope = scope;
        self.scheduled = None;
        self.waiting.clear();
        self.remembered.clear();
        self.order.clear();
    }

    fn schedule(&mut self) -> Option<u64> {
        if self.scheduled.is_some() || self.waiting.is_empty() { return None; }
        self.next_ticket = self.next_ticket.checked_add(1)?;
        self.scheduled = Some(self.next_ticket);
        self.scheduled
    }

    fn lookup(&mut self, scope: Scope, id: u64) -> (Option<Estimate>, Option<u64>) {
        if self.scope != Some(scope) { self.reset(Some(scope)); }
        if let Some(snapshot) = self.remembered.get(&id) { return (*snapshot, None); }
        if self.waiting.len() < MAX_PENDING { self.waiting.insert(id); }
        (None, self.schedule())
    }

    fn finish(&mut self, ticket: u64, scope: Scope, wanted: BTreeSet<u64>, results: BTreeMap<u64, Estimate>) -> Option<u64> {
        if self.scheduled != Some(ticket) || self.scope != Some(scope) { return None; }
        self.scheduled = None;
        for id in wanted {
            self.waiting.remove(&id);
            self.remembered.insert(id, results.get(&id).copied());
            self.order.push_back(id);
        }
        while self.order.len() > MAX_REMEMBERED {
            if let Some(old) = self.order.pop_front() { self.remembered.remove(&old); }
        }
        if let Some(decoration) = &self.decoration {
            for id in results.keys() { decoration.invalidate(Some(*id)); }
        }
        self.schedule()
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

async fn read_estimates(scope: Scope, wanted: &BTreeSet<u64>) -> BTreeMap<u64, Estimate> {
    let ids = wanted.iter().map(|id| format!("\"{id}\"")).collect::<Vec<_>>().join(",");
    let args = vec![scope.account.to_string(), scope.channel.to_string(),
        scope.guild.map(|id| id.to_string()).unwrap_or_default(), format!("[{ids}]")];
    let Ok(result) = sql(include_str!("cache.sql").to_owned(), args).await else { return BTreeMap::new(); };
    if result.rows.len() > wanted.len() { return BTreeMap::new(); }
    let mut verified = BTreeMap::new();
    for row in result.rows {
        let [Cell::Text(id), Cell::Text(nonce), Cell::Text(author)] = row.as_slice() else { return BTreeMap::new(); };
        let Some(id) = snowflake(id).filter(|id| wanted.contains(id)) else { return BTreeMap::new(); };
        let (Some(nonce), Some(author)) = (snowflake(nonce), snowflake(author)) else { continue; };
        if verified.insert(id, Estimate { nonce, author }).is_some() { return BTreeMap::new(); }
    }
    verified
}

struct MidnightcordMessageLatency;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Estime le délai d’envoi lorsqu’un message affiché contient un nonce compatible.",
    author: "Midnightcord, port de MessageLatency par arHSM",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordMessageLatency {
    async fn init() -> Result<(), String> {
        let decoration = decorate(BADGE, Decoration::MessageHeader.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        STATE.with_borrow_mut(|state| state.decoration = Some(decoration));
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        STATE.with_borrow_mut(|state| {
            if !options.enabled { state.reset(None); }
            if let Some(decoration) = &state.decoration { decoration.invalidate(None); }
        });
    }

    async fn account_switched(_user: u64) {
        STATE.with_borrow_mut(|state| {
            state.reset(None);
            if let Some(decoration) = &state.decoration { decoration.invalidate(None); }
        });
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if tag != BADGE || id < 10_000_000_000_000_000 { return None; }
        let options = Options::load();
        if !options.enabled { return None; }
        let scope = Scope::foreground()?;
        let (estimate, ticket) = STATE.with_borrow_mut(|state| state.lookup(scope, id));
        if let Some(ticket) = ticket { defer(READ_CACHE, ticket); }
        let estimate = estimate?;
        if options.ignore_self && estimate.author == scope.account { return None; }
        let label = format_estimate(id, estimate.nonce, options.latency, options.show_millis, options.detect_android)?;
        Some(Rendered { pieces: vec![Piece { text: label, color: None, icons: Vec::new() }], tint: None })
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag != READ_CACHE { return; }
        let Some((scope, wanted)) = STATE.with_borrow(|state| {
            if state.scheduled != Some(ticket) { return None; }
            Some((state.scope?, state.waiting.clone()))
        }) else { return; };
        let current = || {
            if !STATE.with_borrow(|state| state.scheduled == Some(ticket)) { return false; }
            if Scope::foreground() == Some(scope) { return true; }
            STATE.with_borrow_mut(|state| {
                if state.scheduled == Some(ticket) { state.reset(None); }
            });
            false
        };
        if !current() { return; }
        let mut results = read_estimates(scope, &wanted).await;
        if !current() { return; }
        // A newly drawn message may reach the local cache after its first render.
        let missing: BTreeSet<_> = wanted.iter().copied().filter(|id| !results.contains_key(id)).collect();
        if !missing.is_empty() {
            sleep(CACHE_RETRY_MS).await;
            if !current() { return; }
            results.extend(read_estimates(scope, &missing).await);
            if !current() { return; }
        }
        if let Some(next) = STATE.with_borrow_mut(|state| state.finish(ticket, scope, wanted, results)) {
            defer(READ_CACHE, next);
        }
    }
}
