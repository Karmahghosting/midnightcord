/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::thread::LocalKey;

type Decode<T> = fn(&[Cell]) -> Option<(u64, Option<T>)>;

use crate::sunbird::plugin::{
    host::{current_user, defer, sleep},
    stores::{Cell, sql},
    ui::{Decorator, current_place},
};

const MAX_PENDING: usize = 64;
const MAX_REMEMBERED: usize = 256;
const CACHE_RETRY_MS: u32 = 125;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Scope {
    pub(crate) account: u64,
    channel: u64,
    guild: Option<u64>,
}

impl Scope {
    pub(crate) fn foreground() -> Option<Self> {
        let account = current_user().filter(|&id| id != 0)?;
        let place = current_place();
        let channel = place.channel.filter(|&id| id != 0)?;
        (place.guild != Some(0) && current_user() == Some(account)).then_some(Self { account, channel, guild: place.guild })
    }
}

pub(crate) struct Cache<T> {
    pub(crate) decoration: Option<Decorator>,
    scope: Option<Scope>,
    next_ticket: u64,
    scheduled: Option<u64>,
    waiting: BTreeSet<u64>,
    remembered: BTreeMap<u64, Option<T>>,
    order: VecDeque<u64>,
}

impl<T> Default for Cache<T> {
    fn default() -> Self {
        Self { decoration: None, scope: None, next_ticket: 0, scheduled: None, waiting: BTreeSet::new(),
            remembered: BTreeMap::new(), order: VecDeque::new() }
    }
}

impl<T: Copy> Cache<T> {
    fn reset(&mut self, scope: Option<Scope>) {
        self.scope = scope;
        self.scheduled = None;
        self.waiting.clear();
        self.remembered.clear();
        self.order.clear();
    }

    pub(crate) fn refresh(&mut self, reset: bool) {
        if reset { self.reset(None); }
        if let Some(decoration) = &self.decoration { decoration.invalidate(None); }
    }

    fn schedule(&mut self) -> Option<u64> {
        if self.scheduled.is_some() || self.waiting.is_empty() { return None; }
        self.next_ticket = self.next_ticket.checked_add(1)?;
        self.scheduled = Some(self.next_ticket);
        self.scheduled
    }

    pub(crate) fn lookup(&mut self, scope: Scope, id: u64) -> (Option<T>, Option<u64>) {
        if self.scope != Some(scope) { self.reset(Some(scope)); }
        if let Some(snapshot) = self.remembered.get(&id) { return (*snapshot, None); }
        if self.waiting.len() < MAX_PENDING { self.waiting.insert(id); }
        (None, self.schedule())
    }

    fn finish(&mut self, ticket: u64, scope: Scope, wanted: BTreeSet<u64>, results: BTreeMap<u64, T>) -> Option<u64> {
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

async fn load<T>(scope: Scope, wanted: &BTreeSet<u64>, statement: &str, decode: Decode<T>) -> BTreeMap<u64, T> {
    let ids = wanted.iter().map(|id| format!("\"{id}\"")).collect::<Vec<_>>().join(",");
    let args = vec![scope.account.to_string(), scope.channel.to_string(),
        scope.guild.map(|id| id.to_string()).unwrap_or_default(), format!("[{ids}]")];
    let Ok(result) = sql(statement.to_owned(), args).await else { return BTreeMap::new(); };
    if result.rows.len() > wanted.len() { return BTreeMap::new(); }
    let mut verified = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for row in &result.rows {
        let Some((id, value)) = decode(row) else { return BTreeMap::new(); };
        if !wanted.contains(&id) || !seen.insert(id) { return BTreeMap::new(); }
        if let Some(value) = value { verified.insert(id, value); }
    }
    verified
}

pub(crate) async fn fill<T: Copy + 'static>(cache: &'static LocalKey<RefCell<Cache<T>>>, tag: u32, ticket: u64,
    statement: &str, decode: Decode<T>) {
    let Some((scope, wanted)) = cache.with_borrow(|state| {
        if state.scheduled != Some(ticket) { return None; }
        Some((state.scope?, state.waiting.clone()))
    }) else { return; };
    let current = || {
        if !cache.with_borrow(|state| state.scheduled == Some(ticket)) { return false; }
        if Scope::foreground() == Some(scope) { return true; }
        cache.with_borrow_mut(|state| {
            if state.scheduled == Some(ticket) { state.reset(None); }
        });
        false
    };
    if !current() { return; }
    let mut results = load(scope, &wanted, statement, decode).await;
    if !current() { return; }
    // A newly drawn message may reach the local cache after its first render.
    let missing: BTreeSet<_> = wanted.iter().copied().filter(|id| !results.contains_key(id)).collect();
    if !missing.is_empty() {
        sleep(CACHE_RETRY_MS).await;
        if !current() { return; }
        results.extend(load(scope, &missing, statement, decode).await);
        if !current() { return; }
    }
    if let Some(next) = cache.with_borrow_mut(|state| state.finish(ticket, scope, wanted, results)) {
        defer(tag, next);
    }
}
