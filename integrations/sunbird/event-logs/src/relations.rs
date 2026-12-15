/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, VecDeque};

pub(crate) const MAX_RELATIONS: usize = 1_500;
pub(crate) const MAX_ENTRIES: usize = 48;
const MAX_PENDING: usize = 24;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Kind { Friend = 1, Block = 2, Incoming = 3, Outgoing = 4 }

impl Kind {
    pub(crate) fn decode(value: i64) -> Option<Self> {
        match value { 1 => Some(Self::Friend), 2 => Some(Self::Block),
            3 => Some(Self::Incoming), 4 => Some(Self::Outgoing), _ => None }
    }

    pub(crate) fn label(self, removed: bool) -> &'static str {
        match (self, removed) {
            (Self::Friend, false) => "Ami ajouté",
            (Self::Friend, true) => "Ami retiré",
            (Self::Block, false) => "Compte bloqué",
            (Self::Block, true) => "Compte débloqué",
            (Self::Incoming, false) => "Demande d’ami reçue",
            (Self::Incoming, true) => "Demande reçue retirée",
            (Self::Outgoing, false) => "Demande d’ami envoyée",
            (Self::Outgoing, true) => "Demande envoyée retirée",
        }
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct Relation { pub(crate) kind: Kind, pub(crate) name: Option<String> }

pub(crate) enum Change { Added(Kind), Removed(Option<Kind>) }

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Entry {
    pub(crate) user: u64,
    pub(crate) relation: Relation,
    pub(crate) removed: bool,
    pub(crate) at: u64,
}

pub(crate) struct Journal {
    baseline: BTreeMap<u64, Relation>,
    pending: BTreeMap<u64, u64>,
    revision: u64,
    pub(crate) entries: VecDeque<Entry>,
}

impl Journal {
    pub(crate) fn new(baseline: BTreeMap<u64, Relation>) -> Self {
        Self { baseline, pending: BTreeMap::new(), revision: 0, entries: VecDeque::new() }
    }

    pub(crate) fn begin(&mut self, user: u64, change: &Change) -> Option<u64> {
        // A removal needs a verified previous relationship even when the event omits its type.
        if let Change::Removed(kind) = change {
            let known = self.baseline.get(&user).is_some_and(|previous| kind.is_none_or(|kind| kind == previous.kind));
            if !known {
                self.pending.remove(&user);
                return None;
            }
        }
        if self.pending.len() >= MAX_PENDING && !self.pending.contains_key(&user) { return None; }
        self.revision = self.revision.checked_add(1)?;
        self.pending.insert(user, self.revision);
        Some(self.revision)
    }

    pub(crate) fn pending(&self, user: u64, token: u64) -> bool {
        self.pending.get(&user) == Some(&token)
    }

    pub(crate) fn apply(&mut self, user: u64, token: u64, change: Change, at: u64, witness: Option<(usize, Option<Relation>)>) {
        if !self.pending(user, token) { return; }
        self.pending.remove(&user);
        let (relation, removed) = match (change, witness) {
            (Change::Removed(_), Some((0, None))) => (self.baseline.remove(&user), true),
            (Change::Added(kind), Some((1, Some(relation)))) if relation.kind == kind => {
                let previous = self.baseline.get(&user);
                if previous.is_none() && self.baseline.len() >= MAX_RELATIONS { return; }
                let changed = previous.is_none_or(|previous| previous.kind != kind);
                self.baseline.insert(user, relation.clone());
                (changed.then_some(relation), false)
            }
            _ => return,
        };
        if let Some(relation) = relation {
            self.entries.push_front(Entry { user, relation, removed, at });
            self.entries.truncate(MAX_ENTRIES);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn friend() -> Relation { Relation { kind: Kind::Friend, name: Some("Alice".to_owned()) } }

    #[test]
    fn only_a_current_event_with_matching_cache_evidence_updates_the_log() {
        let mut journal = Journal::new(BTreeMap::from([(1, friend())]));
        assert!(journal.begin(1, &Change::Removed(Some(Kind::Block))).is_none());
        let stale = journal.begin(1, &Change::Removed(None)).unwrap();
        let latest = journal.begin(1, &Change::Removed(None)).unwrap();
        journal.apply(1, stale, Change::Removed(None), 1, Some((0, None)));
        journal.apply(1, latest, Change::Removed(None), 2, Some((1, None)));
        assert!(journal.entries.is_empty());
        let removal = journal.begin(1, &Change::Removed(None)).unwrap();
        journal.apply(1, removal, Change::Removed(None), 3, Some((0, None)));
        assert_eq!(journal.entries[0].relation.kind, Kind::Friend);
        assert!(journal.entries[0].removed);
        assert!(journal.begin(1, &Change::Removed(None)).is_none());
    }

    #[test]
    fn a_removal_invalidates_an_earlier_add_even_if_the_add_was_not_verified_yet() {
        let mut journal = Journal::new(BTreeMap::new());
        let add = journal.begin(1, &Change::Added(Kind::Friend)).unwrap();
        assert!(journal.begin(1, &Change::Removed(Some(Kind::Friend))).is_none());
        journal.apply(1, add, Change::Added(Kind::Friend), 1, Some((1, Some(friend()))));
        assert!(journal.entries.is_empty());
    }

    #[test]
    fn accepted_changes_are_bounded_and_repeated_relationship_types_do_not_duplicate_entries() {
        let mut journal = Journal::new(BTreeMap::new());
        for user in 1..=64 {
            for _ in 0..2 {
                let token = journal.begin(user, &Change::Added(Kind::Friend)).unwrap();
                journal.apply(user, token, Change::Added(Kind::Friend), user, Some((1, Some(friend()))));
            }
        }
        assert_eq!(journal.entries.len(), 48);
        assert_eq!(journal.entries.front().unwrap().user, 64);
        assert_eq!(journal.entries.back().unwrap().user, 17);
    }
}
