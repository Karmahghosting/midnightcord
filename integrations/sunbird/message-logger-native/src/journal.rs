/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, VecDeque};

use crate::discord_timestamp::parse_timestamp;

pub(crate) const MAX_MESSAGES: usize = 16;
pub(crate) const SESSION_DURATION: u64 = 30 * 60_000;
const MAX_ENTRIES: usize = 48;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(crate) struct Revision(pub(crate) u64, u32);

impl Revision {
    pub(crate) fn parse(text: &str, observed_at: u64) -> Option<Self> {
        let (millis, _) = parse_timestamp(text)?;
        if millis > observed_at.saturating_add(5 * 60_000) { return None; }
        let fraction = text.as_bytes().get(19..)?.strip_prefix(b".").unwrap_or_default();
        let mut digits = fraction.iter().copied().take_while(u8::is_ascii_digit).skip(3);
        let sub_millis = (0..6).fold(0, |value, _| value * 10 + u32::from(digits.next().unwrap_or(b'0') - b'0'));
        Some(Self(millis, sub_millis))
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct Version {
    pub(crate) edited: Option<Revision>,
    pub(crate) excerpt: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind { Followed, Edited, Deleted }

#[derive(Clone)]
pub(crate) struct Entry {
    pub(crate) message: u64,
    pub(crate) at: u64,
    pub(crate) kind: Kind,
    pub(crate) before: Option<String>,
    pub(crate) after: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Change { Edit(Revision), Remove }

struct Tracked {
    author: u64,
    latest: Version,
    deleted: bool,
    pending: Option<(u64, Change)>,
}

pub(crate) struct Journal {
    started: u64,
    tracked: BTreeMap<u64, Tracked>,
    next_token: u64,
    pub(crate) entries: VecDeque<Entry>,
}

impl Journal {
    pub(crate) fn new(started: u64) -> Self {
        Self { started, tracked: BTreeMap::new(), next_token: 0, entries: VecDeque::new() }
    }

    pub(crate) fn current(&self, now: u64) -> bool {
        now >= self.started && now - self.started < SESSION_DURATION
    }

    pub(crate) fn follow(&mut self, message: u64, author: u64, version: Version, now: u64) -> bool {
        if !self.current(now) || self.tracked.contains_key(&message) || self.tracked.len() >= MAX_MESSAGES { return false; }
        self.add(Entry { message, at: now, kind: Kind::Followed, before: None, after: version.excerpt.clone() });
        self.tracked.insert(message, Tracked { author, latest: version, deleted: false, pending: None });
        true
    }

    pub(crate) fn author(&self, message: u64) -> Option<u64> {
        self.tracked.get(&message).filter(|tracked| !tracked.deleted).map(|tracked| tracked.author)
    }

    pub(crate) fn contains(&self, message: u64) -> bool { self.tracked.contains_key(&message) }

    pub(crate) fn has_capacity(&self) -> bool { self.tracked.len() < MAX_MESSAGES }

    pub(crate) fn begin(&mut self, message: u64, edit: Option<Revision>) -> Option<u64> {
        let tracked = self.tracked.get_mut(&message).filter(|tracked| !tracked.deleted)?;
        if matches!(tracked.pending, Some((_, Change::Remove))) { return None; }
        if let Some(edit) = edit {
            let pending = match tracked.pending {
                Some((_, Change::Edit(edit))) => Some(edit),
                _ => None,
            };
            if Some(edit) <= tracked.latest.edited || Some(edit) <= pending { return None; }
        }
        self.next_token = self.next_token.checked_add(1)?;
        tracked.pending = Some((self.next_token, edit.map_or(Change::Remove, Change::Edit)));
        Some(self.next_token)
    }

    pub(crate) fn pending(&self, message: u64, token: u64) -> bool {
        self.tracked.get(&message).is_some_and(|tracked| {
            !tracked.deleted && tracked.pending.is_some_and(|(active, _)| active == token)
        })
    }

    pub(crate) fn finish_edit(&mut self, message: u64, token: u64, verified: Option<Version>) {
        if !self.pending(message, token) { return; }
        let Some(tracked) = self.tracked.get_mut(&message) else { return; };
        let Some((_, Change::Edit(expected))) = tracked.pending else { return; };
        tracked.pending = None;
        let Some(version) = verified.filter(|version| version.edited == Some(expected)) else { return; };
        let before = std::mem::replace(&mut tracked.latest, version);
        let after = tracked.latest.excerpt.clone();
        self.add(Entry { message, at: expected.0, kind: Kind::Edited, before: before.excerpt, after });
    }

    pub(crate) fn finish_removal(&mut self, message: u64, token: u64, absent: bool, at: u64) {
        if !self.pending(message, token) { return; }
        let Some(tracked) = self.tracked.get_mut(&message) else { return; };
        if !matches!(tracked.pending, Some((_, Change::Remove))) { return; }
        tracked.pending = None;
        if !absent { return; }
        tracked.deleted = true;
        let before = tracked.latest.excerpt.take();
        self.add(Entry { message, at, kind: Kind::Deleted, before, after: None });
    }

    pub(crate) fn forget(&mut self, message: u64) {
        self.tracked.remove(&message);
        self.entries.retain(|entry| entry.message != message);
    }

    fn add(&mut self, entry: Entry) {
        let position = self.entries.iter().position(|existing| existing.at <= entry.at).unwrap_or(self.entries.len());
        self.entries.insert(position, entry);
        self.entries.truncate(MAX_ENTRIES);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(edited: Option<u64>, text: &str) -> Version {
        Version { edited: edited.map(|timestamp| Revision(timestamp, 0)), excerpt: Some(text.to_owned()) }
    }

    #[test]
    fn requires_exact_editor_revision_and_keeps_before_and_after() {
        let mut journal = Journal::new(1);
        assert!(journal.follow(3, 5, version(None, "début"), 2));
        let first = journal.begin(3, Some(Revision(20, 0))).unwrap();
        let newer = journal.begin(3, Some(Revision(21, 0))).unwrap();
        assert!(!journal.pending(3, first));
        journal.finish_edit(3, first, Some(version(Some(20), "stale")));
        journal.finish_edit(3, newer, Some(version(Some(20), "wrong")));
        assert_eq!(journal.entries.len(), 1);
        let retry = journal.begin(3, Some(Revision(21, 0))).unwrap();
        journal.finish_edit(3, retry, Some(version(Some(21), "suite")));
        assert_eq!(journal.entries[0].before.as_deref(), Some("début"));
        assert_eq!(journal.entries[0].after.as_deref(), Some("suite"));
        assert!(journal.begin(3, Some(Revision(20, 0))).is_none());
    }

    #[test]
    fn confirmed_deletion_invalidates_edit_and_forgets_all_rows_on_request() {
        let mut journal = Journal::new(1);
        journal.follow(3, 5, version(None, "visible"), 2);
        let editing = journal.begin(3, Some(Revision(20, 0))).unwrap();
        let deleting = journal.begin(3, None).unwrap();
        journal.finish_edit(3, editing, Some(version(Some(20), "stale")));
        assert!(journal.begin(3, Some(Revision(21, 0))).is_none());
        journal.finish_removal(3, deleting, false, 21);
        assert_eq!(journal.author(3), Some(5));
        let verified_deletion = journal.begin(3, None).unwrap();
        journal.finish_removal(3, verified_deletion, true, 23);
        assert_eq!(journal.author(3), None);
        assert!(journal.contains(3));
        assert_eq!(journal.entries[0].before.as_deref(), Some("visible"));
        journal.forget(3);
        assert!(journal.entries.is_empty());
    }

    #[test]
    fn forgetting_a_message_revokes_pending_reads_even_after_following_it_again() {
        let mut journal = Journal::new(1);
        assert!(journal.follow(3, 5, version(None, "ancien"), 2));
        let abandoned = journal.begin(3, Some(Revision(30, 0))).unwrap();
        journal.forget(3);
        assert!(journal.follow(3, 5, version(None, "nouveau"), 4));
        let pending = journal.begin(3, Some(Revision(30, 0))).unwrap();
        journal.finish_edit(3, abandoned, Some(version(Some(30), "périmé")));
        journal.finish_edit(3, pending, Some(version(Some(30), "correct")));
        assert_eq!(journal.entries.front().unwrap().before.as_deref(), Some("nouveau"));
        assert_eq!(journal.entries.front().unwrap().after.as_deref(), Some("correct"));
    }

    #[test]
    fn accepts_the_full_selection_limit_and_enforces_session_expiration() {
        let mut journal = Journal::new(100);
        for id in 1..=MAX_MESSAGES as u64 {
            assert!(journal.follow(id, 5, version(None, "visible"), 101));
        }
        assert!(!journal.has_capacity());
        assert!(!journal.follow(100, 5, version(None, "néant"), 101));
        assert!(!journal.current(99));
        assert!(!journal.current(100 + SESSION_DURATION));
        let now = Revision::parse("2026-12-15T12:00:00Z", u64::MAX).unwrap().0;
        assert!(Revision::parse("2026-02-29T12:00:00Z", now).is_none());
        assert!(Revision::parse("2026-12-15T12:06:00Z", now).is_none());
        assert_eq!(Revision::parse("2026-12-15T13:00:00+01:00", now), Some(Revision(now, 0)));
        let first = Revision::parse("2026-12-15T12:00:00.123400Z", now).unwrap();
        let later = Revision::parse("2026-12-15T13:00:00.123401+01:00", now).unwrap();
        assert_eq!(first, Revision(now + 123, 400_000));
        assert_eq!(later.0, first.0);
        assert!(later > first);
        assert_eq!(first, Revision::parse("2026-12-15T12:00:00.1234Z", now).unwrap());
    }
}
