/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, VecDeque};
use std::rc::{Rc, Weak};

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

pub(super) struct LoggedEntry {
    pub(super) entry: Rc<Entry>,
    pub(super) unread: bool,
}

pub(crate) struct Journal {
    baseline: BTreeMap<u64, Relation>,
    pending: BTreeMap<u64, u64>,
    revision: u64,
    pub(super) entries: VecDeque<LoggedEntry>,
}

impl Journal {
    pub(crate) fn new(baseline: BTreeMap<u64, Relation>) -> Self {
        Self { baseline, pending: BTreeMap::new(), revision: 0, entries: VecDeque::new() }
    }

    fn displayed_index(&self, displayed: &Weak<Entry>) -> Option<usize> {
        let entry = displayed.upgrade()?;
        self.entries.iter().position(|row| Rc::ptr_eq(&row.entry, &entry))
    }

    pub(crate) fn displayed_user(&self, displayed: &Weak<Entry>) -> Option<u64> {
        self.displayed_index(displayed).map(|index| self.entries[index].entry.user)
    }

    pub(super) fn mark_read(&mut self, displayed: &Weak<Entry>) {
        if let Some(index) = self.displayed_index(displayed) {
            self.entries[index].unread = false;
        }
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
            self.entries.push_front(LoggedEntry {
                entry: Rc::new(Entry { user, relation, removed, at }),
                unread: true,
            });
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
        assert_eq!(journal.entries[0].entry.relation.kind, Kind::Friend);
        assert!(journal.entries[0].entry.removed);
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
        assert_eq!(journal.entries.front().unwrap().entry.user, 64);
        assert_eq!(journal.entries.back().unwrap().entry.user, 17);
    }

    #[test]
    fn copying_uses_the_rendered_row_even_after_another_contact_moves_its_position() {
        let mut journal = Journal::new(BTreeMap::new());
        for user in 1..=8 {
            let token = journal.begin(user, &Change::Added(Kind::Friend)).unwrap();
            journal.apply(user, token, Change::Added(Kind::Friend), user, Some((1, Some(friend()))));
        }
        let selected = Rc::downgrade(&journal.entries[6].entry);
        let token = journal.begin(9, &Change::Added(Kind::Friend)).unwrap();
        journal.apply(9, token, Change::Added(Kind::Friend), 9, Some((1, Some(friend()))));
        assert_eq!(journal.entries[6].entry.user, 3);
        assert_eq!(journal.displayed_user(&selected), Some(2));
        journal.mark_read(&selected);
        assert!(journal.entries[6].unread);
        assert!(!journal.entries[7].unread);
    }

    #[test]
    fn a_replacement_with_identical_data_and_a_dropped_row_cannot_keep_a_copy_action_valid() {
        let mut journal = Journal::new(BTreeMap::new());
        let token = journal.begin(17, &Change::Added(Kind::Friend)).unwrap();
        journal.apply(17, token, Change::Added(Kind::Friend), 100, Some((1, Some(friend()))));
        let old = Rc::clone(&journal.entries.front().unwrap().entry);
        let displayed = Rc::downgrade(&old);
        assert_eq!(journal.displayed_user(&displayed), Some(17));
        journal.mark_read(&displayed);
        assert!(!journal.entries.front().unwrap().unread);
        let mut replacement = Journal::new(BTreeMap::new());
        let token = replacement.begin(17, &Change::Added(Kind::Friend)).unwrap();
        replacement.apply(17, token, Change::Added(Kind::Friend), 100, Some((1, Some(friend()))));
        assert_eq!(replacement.entries.front().map(|row| &row.entry), Some(&old));
        assert_eq!(replacement.displayed_user(&displayed), None);
        replacement.mark_read(&displayed);
        assert!(replacement.entries.front().unwrap().unread);
        for user in 100..100 + MAX_ENTRIES as u64 {
            let token = journal.begin(user, &Change::Added(Kind::Friend)).unwrap();
            journal.apply(user, token, Change::Added(Kind::Friend), user, Some((1, Some(friend()))));
        }
        assert_eq!(journal.displayed_user(&displayed), None);
        journal.mark_read(&displayed);
        assert!(journal.entries.iter().all(|row| row.unread));
        drop(old);
        assert!(displayed.upgrade().is_none());
    }
}
