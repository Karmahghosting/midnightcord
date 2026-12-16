/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::VecDeque;

use crate::discord_timestamp::parse_timestamp;

pub(super) const LIFETIME: u64 = 30 * 60_000;
pub(super) const MIN_ID: u64 = 10_000_000_000_000_000;
const MAX_PENDING: usize = 8;
const MAX_ENTRIES: usize = 48;
const PAGE_SIZE: usize = 6;
const MAX_DISPATCH_SKEW: u64 = 5_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Kind { Joined, Left }

impl Kind {
    pub(super) const fn event(self) -> &'static str {
        match self { Self::Joined => "GUILD_MEMBER_ADD", Self::Left => "GUILD_MEMBER_REMOVE" }
    }

    pub(super) const fn label(self) -> &'static str {
        match self { Self::Joined => "Arrivée confirmée", Self::Left => "Départ ou retrait" }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Witness { Present(Option<u64>), Absent, Invalid }

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Entry {
    member: u64,
    pub(super) label: String,
    pub(super) at: u64,
    pub(super) kind: Kind,
}

#[derive(Clone)]
pub(super) struct Reading {
    sequence: u64,
    entry: Entry,
    joined_at: Option<u64>,
}

impl Reading {
    pub(super) fn member(&self) -> u64 { self.entry.member }

    pub(super) fn agrees(&self, witness: Witness) -> bool {
        match (self.entry.kind, witness) {
            (Kind::Joined, Witness::Present(Some(at))) => self.joined_at == Some(at),
            // Some stock caches only retain the member identity. In that case the
            // attested arrival must carry a timestamp close to the observed dispatch.
            (Kind::Joined, Witness::Present(None)) => self.joined_at
                .is_some_and(|at| at.abs_diff(self.entry.at) <= MAX_DISPATCH_SKEW),
            (Kind::Left, Witness::Absent) => true,
            _ => false,
        }
    }
}

pub(super) struct Journal {
    started: u64,
    next: u64,
    working: bool,
    pending: VecDeque<Reading>,
    entries: Vec<(u64, Entry)>,
}

fn unsafe_character(ch: char) -> bool {
    ch.is_control() || matches!(ch,
        '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

fn safe_name(value: &str) -> Option<&str> {
    if value.len() > 128 || value.chars().any(unsafe_character) { return None; }
    let value = value.trim();
    if value.is_empty()
        || value.contains(['@', ':', '/', '\\', '?', '#'])
        || value.chars().filter(char::is_ascii_digit).take(7).count() >= 7
        || value.split_whitespace().any(|part| part.len() >= 24 && part.is_ascii())
    {
        return None;
    }
    Some(value)
}

pub(super) fn timestamp(value: &str) -> Option<u64> {
    if value.len() > 35 { return None; }
    Some(parse_timestamp(value)?.0)
}

pub(super) fn id(value: &str) -> Option<u64> {
    value.parse::<u64>().ok().filter(|id| *id >= MIN_ID && id.to_string() == value)
}

pub(super) fn search(value: String) -> Option<String> {
    (value.len() <= 128 && !value.chars().any(unsafe_character)).then_some(value)
}

pub(super) struct PageRow<'a> {
    pub(super) sequence: u64,
    pub(super) entry: &'a Entry,
}

pub(super) struct Page<'a> {
    pub(super) index: usize,
    pub(super) count: usize,
    pub(super) rows: Vec<PageRow<'a>>,
}

impl Journal {
    pub(super) fn new(started: u64) -> Self {
        Self { started, next: 0, working: false, pending: VecDeque::new(), entries: Vec::new() }
    }

    pub(super) fn current(&self, now: u64) -> bool {
        now.checked_sub(self.started).is_some_and(|elapsed| elapsed < LIFETIME)
    }

    pub(super) fn offer(&mut self, kind: Kind, member: u64, names: [&str; 2], at: u64, joined_at: Option<u64>) -> bool {
        if member < MIN_ID || !self.current(at) || (kind == Kind::Joined
            && !joined_at.is_some_and(|joined| joined >= self.started && joined <= at.saturating_add(MAX_DISPATCH_SKEW)))
        {
            return false;
        }
        let previous = self.pending.iter().position(|event| event.entry.member == member);
        if previous.is_some_and(|idx| self.pending[idx].entry.kind == kind)
            || (previous.is_none() && self.pending.len() >= MAX_PENDING)
        {
            return false;
        }
        let Some(sequence) = self.next.checked_add(1) else { return false; };
        self.next = sequence;
        if let Some(idx) = previous { self.pending.remove(idx); }
        let label = names.into_iter().find_map(safe_name).map(str::to_owned)
            .unwrap_or_else(|| format!("Membre {member}"));
        self.pending.push_back(Reading { sequence, entry: Entry { member, label, at, kind }, joined_at });
        !std::mem::replace(&mut self.working, true)
    }

    pub(super) fn begin(&mut self) -> Option<Reading> {
        let reading = self.pending.front().cloned();
        if reading.is_none() { self.working = false; }
        reading
    }

    pub(super) fn pending(&self, reading: &Reading) -> bool {
        self.pending.iter().any(|entry| entry.sequence == reading.sequence)
    }

    pub(super) fn finish(&mut self, reading: Reading, witness: Witness) -> bool {
        let Some(index) = self.pending.iter().position(|event| event.sequence == reading.sequence) else {
            return false;
        };
        self.pending.remove(index);
        if !reading.agrees(witness) || self.entries.iter().find(|(_, entry)| entry.member == reading.member())
            .is_some_and(|(_, entry)| entry.kind == reading.entry.kind)
        {
            return false;
        }
        let priority = (reading.entry.at, reading.sequence);
        let index = self.entries.partition_point(|(seq, entry)| (entry.at, *seq) > priority);
        self.entries.insert(index, (reading.sequence, reading.entry));
        self.entries.truncate(MAX_ENTRIES);
        true
    }

    pub(super) fn page(&self, filter: Option<Kind>, query: &str, requested: usize) -> Page<'_> {
        let query = query.trim().to_lowercase();
        let searched_member = id(&query);
        let entries = self.entries.iter().filter(|(_, entry)| {
            filter.is_none_or(|kind| entry.kind == kind)
                && (query.is_empty() || searched_member == Some(entry.member) || entry.label.to_lowercase().contains(&query)
                    || entry.kind.label().to_lowercase().contains(&query))
        }).collect::<Vec<_>>();
        let count = entries.len().div_ceil(PAGE_SIZE).max(1);
        let index = requested.min(count - 1);
        let rows = entries.into_iter().skip(index * PAGE_SIZE).take(PAGE_SIZE)
            .map(|(sequence, entry)| PageRow { sequence: *sequence, entry }).collect();
        Page { index, count, rows }
    }

    pub(super) fn member_for_sequence(&self, sequence: u64) -> Option<u64> {
        self.entries.iter().find(|(id, _)| *id == sequence).map(|(_, entry)| entry.member)
    }

    #[cfg(target_arch = "wasm32")]
    pub(super) fn timeline_entries(&self) -> impl Iterator<Item = &Entry> {
        self.entries.iter().map(|(_, entry)| entry)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: u64 = 1_798_500_000_000;
    const MEMBER: u64 = 100_000_000_000_000_001;

    fn finish_all(journal: &mut Journal) {
        while let Some(reading) = journal.begin() {
            let witness = reading.joined_at.map_or(Witness::Absent, |at| Witness::Present(Some(at)));
            journal.finish(reading, witness);
        }
    }

    #[test]
    fn exact_names_and_verified_member_transitions_follow_the_current_session() {
        let mut journal = Journal::new(START);
        assert_eq!(Kind::Joined.event(), "GUILD_MEMBER_ADD");
        assert_eq!(Kind::Left.event(), "GUILD_MEMBER_REMOVE");
        assert!(!journal.offer(Kind::Joined, MEMBER, ["Alice", ""], START, Some(START - 1)));
        assert!(!journal.offer(Kind::Joined, MEMBER, ["Alice", ""], START, Some(START + 5_001)));
        assert!(journal.offer(Kind::Joined, MEMBER, ["Alice", ""], START, Some(START)));
        let first = journal.begin().unwrap();
        assert!(!journal.finish(first, Witness::Present(Some(START + 1))));
        assert!(journal.begin().is_none());
        assert!(journal.offer(Kind::Joined, MEMBER, ["Alice", ""], START + 2, Some(START)));
        finish_all(&mut journal);
        assert!(journal.offer(Kind::Joined, MEMBER, ["Duplication", ""], START + 3, Some(START)));
        finish_all(&mut journal);
        assert_eq!(journal.page(None, "", 0).rows.len(), 1);
        assert!(journal.offer(Kind::Left, MEMBER, ["", "alice"], START + 4, None));
        let leave = journal.begin().unwrap();
        assert!(!journal.finish(leave, Witness::Invalid));
        assert!(journal.begin().is_none());
        assert!(journal.offer(Kind::Left, MEMBER, ["", "alice"], START + 5, None));
        finish_all(&mut journal);
        assert_eq!(journal.page(None, "", 0).rows.iter().map(|row| row.entry.kind).collect::<Vec<_>>(),
            [Kind::Left, Kind::Joined]);
        assert!(journal.current(START + LIFETIME - 1));
        assert!(!journal.current(START + LIFETIME));
        assert!(!journal.current(START - 1));
    }

    #[test]
    fn opposite_membership_signal_supersedes_the_in_flight_proof_and_pending_is_bounded() {
        let mut journal = Journal::new(START);
        assert!(journal.offer(Kind::Joined, MEMBER, ["Alice", ""], START, Some(START)));
        let arrival = journal.begin().unwrap();
        assert!(!journal.offer(Kind::Left, MEMBER, ["Alice", ""], START + 1, None));
        for offset in 1..=MAX_PENDING as u64 {
            assert!(!journal.offer(Kind::Left, MEMBER + offset, ["Bob", ""], START + 1, None));
        }
        assert!(!journal.pending(&arrival));
        assert!(!journal.finish(arrival, Witness::Present(Some(START))));
        finish_all(&mut journal);
        assert_eq!(journal.page(None, "", usize::MAX).count, 2);
        assert_eq!(journal.page(None, "", 1).rows.len(), 2);
        assert!(journal.page(Some(Kind::Joined), "", 0).rows.is_empty());
        assert!(journal.entries.iter().all(|(_, row)| row.member != MEMBER + MAX_PENDING as u64));
    }

    #[test]
    fn bounds_history_and_filters_rendered_names_and_event_labels() {
        let mut journal = Journal::new(START);
        for index in 0..60 {
            assert!(journal.offer(Kind::Left, MEMBER + index, ["", "Pôle"], START + index, None));
            finish_all(&mut journal);
        }
        let results = journal.page(Some(Kind::Left), "PÔLE", 99);
        assert_eq!((results.index, results.count, results.rows.len()), (7, 8, 6));
        assert_eq!(results.rows.last().unwrap().entry.member, MEMBER + 12);
        let by_id = journal.page(None, &(MEMBER + 12).to_string(), 0);
        assert_eq!(by_id.rows.len(), 1);
        assert_eq!(by_id.rows[0].entry.label, "Pôle");
        assert_eq!(journal.page(None, "départ ou retrait", 0).rows.len(), 6);
        assert!(journal.page(Some(Kind::Joined), "pôle", 0).rows.is_empty());
        assert_eq!(search(" Élise ".to_owned()).as_deref(), Some(" Élise "));
        assert!(search("a\u{202e}".to_owned()).is_none());
        assert!(search("a".repeat(129)).is_none());
    }

    #[test]
    fn member_selection_uses_the_captured_filtered_page_order_even_with_duplicate_labels() {
        let mut journal = Journal::new(START);
        for offset in 0..8 {
            assert!(journal.offer(Kind::Left, MEMBER + offset, ["Camille", ""], START, None));
            finish_all(&mut journal);
        }
        assert!(journal.offer(Kind::Left, MEMBER + 8, ["Alex", ""], START, None));
        finish_all(&mut journal);
        let page = journal.page(Some(Kind::Left), "camille", 1);
        assert_eq!((page.index, page.count, page.rows.len()), (1, 2, 2));
        assert!(page.rows.iter().all(|row| row.entry.label == "Camille" && row.entry.at == START));
        let captured: Vec<_> = page.rows.into_iter().map(|row| row.sequence).collect();
        assert_eq!(journal.member_for_sequence(captured[0]), Some(MEMBER + 1));
        assert_eq!(journal.member_for_sequence(captured[1]), Some(MEMBER));

        assert!(journal.offer(Kind::Left, MEMBER + 9, ["Camille", ""], START + 1, None));
        finish_all(&mut journal);
        let current = journal.page(Some(Kind::Left), "camille", 1);
        assert_ne!(current.rows[1].sequence, captured[1]);
        assert_eq!(journal.member_for_sequence(captured[1]), Some(MEMBER));
    }

    #[test]
    fn a_repeated_same_time_member_event_does_not_replace_an_evicted_choice() {
        let mut journal = Journal::new(START);
        assert!(journal.offer(Kind::Left, MEMBER, ["Camille", ""], START, None));
        finish_all(&mut journal);
        let original = journal.page(None, "", 0).rows[0].sequence;
        for offset in 1..=MAX_ENTRIES as u64 {
            assert!(journal.offer(Kind::Left, MEMBER + offset, ["Camille", ""], START, None));
            finish_all(&mut journal);
        }
        assert_eq!(journal.member_for_sequence(original), None);
        assert!(journal.offer(Kind::Left, MEMBER, ["Camille", ""], START, None));
        finish_all(&mut journal);
        let replacement = journal.page(None, "", 0).rows[0].sequence;
        assert_ne!(original, replacement);
        assert_eq!(journal.member_for_sequence(original), None);
        assert_eq!(journal.member_for_sequence(replacement), Some(MEMBER));
    }

    #[test]
    fn an_exact_member_without_a_cached_date_only_proves_a_recent_arrival_dispatch() {
        let mut journal = Journal::new(START);
        assert!(journal.offer(Kind::Joined, MEMBER, ["Alice", ""], START + MAX_DISPATCH_SKEW + 1, Some(START)));
        let replay = journal.begin().unwrap();
        assert!(!journal.finish(replay, Witness::Present(None)));
        assert!(journal.begin().is_none());
        assert!(journal.offer(Kind::Joined, MEMBER, ["Alice", ""], START + MAX_DISPATCH_SKEW, Some(START)));
        let fresh = journal.begin().unwrap();
        assert!(journal.finish(fresh, Witness::Present(None)));
        assert!(journal.begin().is_none());
        assert!(journal.offer(Kind::Left, MEMBER, ["Alice", ""], START + MAX_DISPATCH_SKEW + 2, None));
        let departure = journal.begin().unwrap();
        assert!(!journal.finish(departure, Witness::Present(None)));
        assert_eq!(journal.page(None, "", 0).rows.len(), 1);
    }

    #[test]
    fn sanitizes_names_and_normalizes_persisted_timestamp_offsets() {
        let mut journal = Journal::new(START);
        assert!(journal.offer(Kind::Left, MEMBER, ["https://example.com", "+33 000 000 000"], START, None));
        finish_all(&mut journal);
        assert_eq!(journal.page(None, "", 0).rows[0].entry.label, format!("Membre {MEMBER}"));
        assert!(journal.offer(Kind::Left, MEMBER + 1, ["Alice\u{202e}", "Alice"], START, None));
        finish_all(&mut journal);
        assert_eq!(journal.page(None, "", 0).rows[0].entry.label, "Alice");
        assert_eq!(timestamp("2026-12-13T04:05:06.129987654+01:00"), timestamp("2026-12-13T03:05:06.129Z"));
        assert!(timestamp("2026-02-29T04:05:06Z").is_none());
        assert_eq!(id("100000000000000001"), Some(MEMBER));
        assert!(id("0100000000000000001").is_none());
    }
}
