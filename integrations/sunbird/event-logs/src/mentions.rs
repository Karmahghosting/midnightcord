/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::timestamp::CivilTime;
use std::collections::VecDeque;

const SESSION_MS: u64 = 30 * 60_000;
const MAX_ENTRIES: usize = 80;
const MAX_PENDING: usize = 8;
pub(crate) const PAGE_SIZE: usize = 5;
const FIRST_SOURCE_ROW: u32 = 8;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Position {
    pub(crate) account: u64,
    pub(crate) channel: u64,
    pub(crate) guild: Option<u64>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Scope {
    pub(crate) account: u64,
    pub(crate) channel: u64,
    pub(crate) guild: u64,
}

impl Scope {
    pub(crate) fn new(position: Position, guild: u64) -> Option<Self> {
        if position.account == 0 || position.channel == 0 || guild == 0
            || position.guild.is_some_and(|visible| visible != guild)
        {
            return None;
        }
        Some(Self { account: position.account, channel: position.channel, guild })
    }

    pub(crate) fn accepts(self, position: Option<Position>) -> bool {
        position.is_some_and(|position| Self::new(position, self.guild) == Some(self))
    }

    fn path(self, message: u64) -> String {
        format!("/channels/{}/{}/{message}", self.guild, self.channel)
    }

    pub(crate) fn url(self, message: u64) -> String {
        "https://discord.com".to_owned() + &self.path(message)
    }

    pub(crate) fn discord_url(self, message: u64) -> String {
        "discord://-".to_owned() + &self.path(message)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Kind { New, Edited }

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Entry {
    pub(crate) message: u64,
    pub(crate) author: u64,
    pub(crate) at: u64,
    pub(crate) kind: Kind,
    pub(crate) deleted_at: Option<u64>,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct LoggedEntry {
    pub(super) entry: Entry,
    pub(super) revision: u64,
    pub(super) unread: bool,
}

impl LoggedEntry {
    fn matches(self, other: Self) -> bool {
        self.revision == other.revision && self.entry == other.entry
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SourceAction { Copy, Open }

impl SourceAction {
    pub(crate) fn offset(self, index: usize) -> u32 {
        FIRST_SOURCE_ROW + index as u32 + if self == Self::Open { PAGE_SIZE as u32 } else { 0 }
    }

    pub(crate) fn from_offset(offset: u32) -> Option<(Self, usize)> {
        let row = offset.checked_sub(FIRST_SOURCE_ROW)? as usize;
        let action = match row / PAGE_SIZE {
            0 => Self::Copy,
            1 => Self::Open,
            _ => return None,
        };
        Some((action, row % PAGE_SIZE))
    }
}

pub(crate) struct SourceRequest {
    entry: Entry,
    invalidated: bool,
}

impl SourceRequest {
    pub(crate) fn new(entry: Entry) -> Option<Self> {
        entry.deleted_at.is_none().then_some(Self { entry, invalidated: false })
    }

    pub(crate) fn message(&self) -> u64 { self.entry.message }

    pub(crate) fn invalidate(&mut self, message: u64, author: Option<u64>) {
        if self.entry.message == message && author.is_none_or(|author| author == self.entry.author) {
            self.invalidated = true;
        }
    }

    pub(crate) fn permits(&self, current: Option<Entry>) -> bool {
        !self.invalidated && current == Some(self.entry)
    }
}

pub(crate) struct Session {
    pub(crate) scope: Scope,
    started: u64,
    pending: Vec<(u64, Kind, u64)>,
    next_ticket: u64,
    entries: VecDeque<LoggedEntry>,
}

impl Session {
    pub(crate) fn new(scope: Scope, started: u64) -> Self {
        Self { scope, started, pending: Vec::new(), next_ticket: 0, entries: VecDeque::new() }
    }

    pub(crate) fn current(&self, position: Option<Position>, now: u64) -> bool {
        now >= self.started && now - self.started < SESSION_MS && self.scope.accepts(position)
    }

    pub(crate) fn reserve(&mut self, message: u64, kind: Kind) -> Option<u64> {
        if message == 0 || self.pending.len() >= MAX_PENDING
            || self.pending.iter().any(|&(id, pending_kind, _)| id == message && pending_kind == kind)
        {
            return None;
        }
        self.next_ticket = self.next_ticket.checked_add(1)?;
        self.pending.push((message, kind, self.next_ticket));
        Some(self.next_ticket)
    }

    pub(crate) fn finish(&mut self, message: u64, kind: Kind, ticket: u64, author: Option<u64>, at: u64) -> bool {
        let Some(pending) = self.pending.iter().position(|key| *key == (message, kind, ticket)) else { return false; };
        self.pending.swap_remove(pending);
        let Some(author) = author.filter(|id| *id != 0 && *id != self.scope.account) else { return false; };
        if let Some(existing) = self.find(message) {
            if existing.deleted_at.is_some() || kind == Kind::New { return false; }
        }
        self.entries.retain(|row| row.entry.message != message);
        self.entries.push_front(LoggedEntry {
            entry: Entry { message, author, at, kind, deleted_at: None },
            revision: ticket,
            unread: true,
        });
        self.entries.truncate(MAX_ENTRIES);
        true
    }

    pub(crate) fn deleted(&mut self, message: u64, at: u64) -> bool {
        self.pending.retain(|entry| entry.0 != message);
        let Some(entry) = self.entries.iter_mut().map(|row| &mut row.entry).find(|entry| entry.message == message) else {
            return false;
        };
        if entry.deleted_at.is_some() { return false; }
        entry.deleted_at = Some(at.max(entry.at));
        true
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.pending.clear();
    }

    pub(crate) fn page_count(&self) -> usize { self.entries.len().div_ceil(PAGE_SIZE).max(1) }

    pub(crate) fn page(&self, page: usize) -> impl Iterator<Item = Entry> + '_ {
        self.entries.iter().skip(page.saturating_mul(PAGE_SIZE)).take(PAGE_SIZE).map(|row| row.entry)
    }

    pub(super) fn timeline_entries(&self) -> impl Iterator<Item = LoggedEntry> + '_ {
        self.entries.iter().copied()
    }

    pub(super) fn timeline_contains(&self, displayed: LoggedEntry) -> bool {
        self.entries.iter().any(|row| row.matches(displayed))
    }

    pub(super) fn mark_read(&mut self, displayed: LoggedEntry) {
        if let Some(row) = self.entries.iter_mut().find(|row| row.matches(displayed)) {
            row.unread = false;
        }
    }

    pub(crate) fn find(&self, message: u64) -> Option<Entry> {
        self.entries.iter().map(|row| row.entry).find(|entry| entry.message == message)
    }
}

pub(crate) fn valid_edit_timestamp(value: &str) -> bool {
    if value.len() > 35 || !value.is_ascii() || value.as_bytes().get(10) != Some(&b'T') { return false; }
    let Some(civil) = value.get(..16) else { return false; };
    if CivilTime::parse(civil).is_none() { return false; }
    let Some(seconds) = value.strip_prefix(civil).and_then(|tail| tail.strip_prefix(':')) else { return false; };
    let Some(digits) = seconds.get(..2) else { return false; };
    if !digits.bytes().all(|byte| byte.is_ascii_digit()) || digits.as_bytes()[0] > b'5' { return false; }
    let tail = &seconds[2..];
    let zone = if let Some(fraction) = tail.strip_prefix('.') {
        let length = fraction.bytes().take_while(u8::is_ascii_digit).count();
        if !(1..=9).contains(&length) { return false; }
        &fraction[length..]
    } else { tail };
    if zone == "Z" { return true; }
    let [b'+' | b'-', hour_a, hour_b, b':', minute_a, minute_b] = *zone.as_bytes() else { return false; };
    [hour_a, hour_b, minute_a, minute_b].iter().all(u8::is_ascii_digit)
        && (hour_a - b'0') * 10 + (hour_b - b'0') < 24 && minute_a <= b'5'
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLACE: Position = Position { account: 1, channel: 2, guild: None };

    #[test]
    fn requires_a_verified_guild_and_stops_at_account_channel_or_deadline() {
        let scope = Scope::new(PLACE, 3).unwrap();
        let session = Session::new(scope, 100);
        assert!(session.current(Some(PLACE), 101));
        assert!(!session.current(Some(Position { account: 9, ..PLACE }), 101));
        assert!(!session.current(Some(Position { channel: 9, ..PLACE }), 101));
        assert!(!session.current(Some(Position { guild: Some(9), ..PLACE }), 101));
        assert!(!session.current(Some(PLACE), 100 + SESSION_MS));
        assert!(Scope::new(PLACE, 0).is_none());
        assert_eq!(scope.url(4), "https://discord.com/channels/3/2/4");
        assert_eq!(scope.discord_url(4), "discord://-/channels/3/2/4");
    }

    #[test]
    fn separates_five_copy_tags_from_five_open_tags() {
        for index in 0..PAGE_SIZE {
            for action in [SourceAction::Copy, SourceAction::Open] {
                assert_eq!(SourceAction::from_offset(action.offset(index)), Some((action, index)));
                assert!(action.offset(index) < 20);
            }
            assert_ne!(SourceAction::Copy.offset(index), SourceAction::Open.offset(index));
        }
        assert_eq!(SourceAction::from_offset(FIRST_SOURCE_ROW - 1), None);
        assert_eq!(SourceAction::from_offset(SourceAction::Open.offset(PAGE_SIZE)), None);
    }

    #[test]
    fn invalidates_an_exact_pending_source_before_an_edit_or_delete_is_visible_in_the_cache() {
        let entry = Entry { message: 4, author: 5, at: 6, kind: Kind::New, deleted_at: None };
        let mut request = SourceRequest::new(entry).unwrap();
        request.invalidate(9, Some(entry.author));
        request.invalidate(entry.message, Some(9));
        assert!(request.permits(Some(entry)));
        assert!(!request.permits(None));
        assert!(!request.permits(Some(Entry { at: 7, kind: Kind::Edited, ..entry })));
        let deleted = Entry { deleted_at: Some(7), ..entry };
        assert!(!request.permits(Some(deleted)));
        assert!(SourceRequest::new(deleted).is_none());
        request.invalidate(entry.message, Some(entry.author));
        assert!(!request.permits(Some(entry)));
        let mut deletion = SourceRequest::new(entry).unwrap();
        deletion.invalidate(entry.message, None);
        assert!(!deletion.permits(Some(entry)));
    }

    #[test]
    fn a_read_marker_does_not_change_source_identity_or_acknowledge_a_new_same_time_revision() {
        let mut session = Session::new(Scope::new(PLACE, 3).unwrap(), 0);
        let ticket = session.reserve(4, Kind::Edited).unwrap();
        assert!(session.finish(4, Kind::Edited, ticket, Some(5), 1));
        let first = session.timeline_entries().next().unwrap();
        let source = SourceRequest::new(first.entry).unwrap();
        assert!(first.unread);
        session.mark_read(first);
        assert!(source.permits(session.find(4)));
        assert!(session.timeline_contains(first));
        assert!(!session.timeline_entries().next().unwrap().unread);

        let ticket = session.reserve(4, Kind::Edited).unwrap();
        assert!(session.finish(4, Kind::Edited, ticket, Some(5), 1));
        let next = session.timeline_entries().next().unwrap();
        assert_eq!(next.entry, first.entry);
        assert!(!session.timeline_contains(first));
        session.mark_read(first);
        assert!(session.timeline_entries().next().unwrap().unread);
        session.mark_read(next);
        assert!(session.deleted(4, 2));
        assert!(!session.timeline_contains(next));
        assert!(!session.timeline_entries().next().unwrap().unread);
    }

    #[test]
    fn evicting_or_clearing_mentions_discards_the_exact_read_marker() {
        let mut session = Session::new(Scope::new(PLACE, 3).unwrap(), 0);
        let first = 10;
        for id in first..first + MAX_ENTRIES as u64 {
            let ticket = session.reserve(id, Kind::New).unwrap();
            assert!(session.finish(id, Kind::New, ticket, Some(5), 1));
        }
        let oldest = session.timeline_entries().last().unwrap();
        session.mark_read(oldest);
        let ticket = session.reserve(1000, Kind::New).unwrap();
        assert!(session.finish(1000, Kind::New, ticket, Some(5), 1));
        assert!(!session.timeline_contains(oldest));
        session.mark_read(oldest);
        assert!(session.timeline_entries().all(|row| row.unread));

        let latest = session.timeline_entries().next().unwrap();
        session.mark_read(latest);
        session.clear();
        let ticket = session.reserve(latest.entry.message, Kind::New).unwrap();
        assert!(session.finish(latest.entry.message, Kind::New, ticket, Some(5), 1));
        assert!(!session.timeline_contains(latest));
        session.mark_read(latest);
        assert!(session.timeline_entries().next().unwrap().unread);
    }

    #[test]
    fn labels_edits_and_rejects_late_pending_reads_after_deletion_or_clear() {
        let mut session = Session::new(Scope::new(PLACE, 3).unwrap(), 0);
        let received = session.reserve(4, Kind::New).unwrap();
        assert!(session.reserve(4, Kind::New).is_none());
        assert!(session.finish(4, Kind::New, received, Some(5), 1));
        let edited = session.reserve(4, Kind::Edited).unwrap();
        assert!(session.finish(4, Kind::Edited, edited, Some(5), 2));
        assert_eq!(session.find(4).unwrap().kind, Kind::Edited);
        let removed = session.reserve(6, Kind::New).unwrap();
        assert!(!session.deleted(6, 105));
        assert!(!session.finish(6, Kind::New, removed, Some(5), 3));
        assert!(session.deleted(4, 106));
        assert_eq!(session.find(4).unwrap().deleted_at, Some(106));
        let prior = session.reserve(7, Kind::New).unwrap();
        session.clear();
        let current = session.reserve(7, Kind::New).unwrap();
        assert!(!session.finish(7, Kind::New, prior, Some(5), 4));
        assert!(!session.finish(7, Kind::New, current, None, 4));
        assert_eq!(session.page(0).count(), 0);
    }

    #[test]
    fn caps_history_pending_reads_and_rejects_unverified_authors() {
        let mut session = Session::new(Scope::new(PLACE, 3).unwrap(), 0);
        for id in 10..110 {
            let ticket = session.reserve(id, Kind::New).unwrap();
            assert!(session.finish(id, Kind::New, ticket, Some(5), id));
        }
        assert_eq!(session.page_count(), 16);
        assert_eq!(session.page(0).next().unwrap().message, 109);
        assert!(session.find(29).is_none());
        let owner = session.reserve(1, Kind::New).unwrap();
        for id in 2..=MAX_PENDING { assert!(session.reserve(id as u64, Kind::New).is_some()); }
        assert!(session.reserve(9, Kind::New).is_none());
        assert!(!session.finish(1, Kind::New, owner, Some(1), 0));
        assert!(session.reserve(9, Kind::New).is_some());
    }

    #[test]
    fn authenticates_the_cache_edit_timestamp_shape() {
        assert!(valid_edit_timestamp("2026-12-13T23:59:37.123456+00:00"));
        assert!(valid_edit_timestamp("2026-12-13T23:59:37Z"));
        for invalid in ["2026-02-29T00:00:00Z", "2026-12-13T23:59:60Z", "2026-12-13T23:59:00+24:00",
            "2026-12-13T23:59:00", "2026-12-13T23:59:00.Z", "2026-12-13 23:59:00Z"]
        {
            assert!(!valid_edit_timestamp(invalid), "{invalid}");
        }
    }
}
