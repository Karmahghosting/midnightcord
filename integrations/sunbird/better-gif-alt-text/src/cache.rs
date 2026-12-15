/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet, VecDeque};

const MAX_PENDING: usize = 64;
const MAX_REMEMBERED: usize = 256;
const MAX_MUTATIONS: usize = 256;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Scope {
    pub account: u64,
    pub channel: u64,
    pub guild: Option<u64>,
}

#[derive(Default)]
pub struct Cache {
    scope: Option<Scope>,
    next_ticket: u64,
    active: Option<u64>,
    waiting: BTreeSet<u64>,
    remembered: BTreeMap<u64, Option<String>>,
    order: VecDeque<u64>,
    changed: BTreeSet<u64>,
    paused: bool,
}

impl Cache {
    pub fn reset(&mut self, scope: Option<Scope>) {
        let next_ticket = self.next_ticket;
        *self = Self { next_ticket, scope, ..Self::default() };
    }

    fn schedule(&mut self) -> Option<u64> {
        if self.paused || self.active.is_some() || self.waiting.is_empty() { return None; }
        self.next_ticket = self.next_ticket.checked_add(1)?;
        self.active = Some(self.next_ticket);
        self.active
    }

    pub fn lookup(&mut self, scope: Scope, id: u64) -> (Option<String>, Option<u64>) {
        if self.scope != Some(scope) { self.reset(Some(scope)); }
        if self.paused || self.changed.contains(&id) { return (None, None); }
        if let Some(label) = self.remembered.get(&id) { return (label.clone(), None); }
        if self.waiting.len() < MAX_PENDING { self.waiting.insert(id); }
        (None, self.schedule())
    }

    pub fn still_current(&self, ticket: u64, scope: Scope) -> bool {
        !self.paused && self.active == Some(ticket) && self.scope == Some(scope)
    }

    pub fn abandon(&mut self, ticket: u64, scope: Scope) {
        if self.still_current(ticket, scope) { self.reset(None); }
    }

    pub fn work(&self, ticket: u64) -> Option<(Scope, Vec<u64>)> {
        let scope = self.scope?;
        self.still_current(ticket, scope).then(|| (scope, self.waiting.iter().copied().collect()))
    }

    pub fn finish(&mut self, ticket: u64, scope: Scope, results: Vec<(u64, Option<String>)>) -> (Vec<u64>, Option<u64>) {
        if !self.still_current(ticket, scope) { return (Vec::new(), None); }
        self.active = None;
        let mut redraw = Vec::new();
        for (id, label) in results {
            if !self.waiting.remove(&id) || self.changed.contains(&id) { continue; }
            if label.is_some() { redraw.push(id); }
            self.remembered.insert(id, label);
            self.order.push_back(id);
        }
        while self.order.len() > MAX_REMEMBERED {
            if let Some(id) = self.order.pop_front() { self.remembered.remove(&id); }
        }
        (redraw, self.schedule())
    }

    // A redraw can ask find-message for the last painted version after a
    // gateway update. Don't use that stale metadata for this room visit.
    pub fn hide_changed(&mut self, scope: Scope, id: u64) -> Invalidate {
        if self.scope != Some(scope) || self.paused || self.changed.contains(&id) {
            return Invalidate::Nothing;
        }
        if self.changed.len() >= MAX_MUTATIONS {
            self.paused = true;
            self.remembered.clear();
            self.waiting.clear();
            self.active = None;
            return Invalidate::All;
        }
        self.changed.insert(id);
        self.waiting.remove(&id);
        self.order.retain(|known| *known != id);
        self.remembered.remove(&id);
        Invalidate::One
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum Invalidate {
    Nothing,
    One,
    All,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn room(channel: u64) -> Scope { Scope { account: 1, channel, guild: Some(5) } }

    #[test]
    fn coalesces_reads_and_rejects_work_from_the_old_scope() {
        let mut state = Cache::default();
        let one = room(2);
        let two = room(3);
        let ticket = state.lookup(one, 10).1.unwrap();
        assert_eq!(state.lookup(one, 11), (None, None));
        assert_eq!(state.work(ticket), Some((one, vec![10, 11])));
        let next = state.lookup(two, 10).1.unwrap();
        assert_ne!(ticket, next);
        state.abandon(ticket, one);
        assert_eq!(state.finish(ticket, one, vec![(10, Some("Old".into()))]), (vec![], None));
        assert_eq!(state.finish(next, two, vec![(10, Some("New".into()))]), (vec![10], None));
        assert_eq!(state.lookup(two, 10), (Some("New".into()), None));
        let pending = state.lookup(two, 9).1.unwrap();
        state.abandon(pending, two);
        assert!(state.lookup(two, 9).1.is_some());
    }

    #[test]
    fn a_changed_message_cannot_be_restored_by_an_in_flight_read() {
        let mut state = Cache::default();
        let scope = room(2);
        let ticket = state.lookup(scope, 10).1.unwrap();
        state.lookup(scope, 11);
        state.hide_changed(scope, 10);
        let results = vec![(10, Some("Spoiler".into())), (11, Some("Visible".into()))];
        assert_eq!(state.finish(ticket, scope, results), (vec![11], None));
        assert_eq!(state.lookup(scope, 10), (None, None));
        assert_eq!(state.hide_changed(scope, 11), Invalidate::One);
        assert_eq!(state.lookup(scope, 11), (None, None));
        assert!(state.lookup(room(3), 10).1.is_some());
    }

    #[test]
    fn a_flood_of_mutations_does_not_restore_stale_captions() {
        let mut state = Cache::default();
        let scope = room(2);
        let ticket = state.lookup(scope, 1_000).1.unwrap();
        for id in 0..MAX_MUTATIONS as u64 { state.hide_changed(scope, id); }
        assert_eq!(state.hide_changed(scope, MAX_MUTATIONS as u64), Invalidate::All);
        assert!(!state.still_current(ticket, scope));
        assert_eq!(state.lookup(scope, 1_000), (None, None));
        assert!(state.lookup(room(3), 1_000).1.is_some());
    }
}
