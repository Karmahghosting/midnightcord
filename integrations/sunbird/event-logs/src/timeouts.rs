/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::VecDeque;

use crate::discord_timestamp::parse_timestamp;

pub(crate) const LIFETIME: u64 = 30 * 60_000;
pub(crate) const PAGE_SIZE: usize = 6;
const MAX_ENTRIES: usize = 24;
const MAX_PENDING: usize = 8;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Deadline { Clear, At(u64) }

impl Deadline {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        (text.len() <= 35).then_some(())?;
        parse_timestamp(text).map(|(at, _)| Self::At(at))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Kind { Started, Changed, Lifted }

impl Kind {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Started => "Exclusion temporaire appliquée",
            Self::Changed => "Échéance modifiée",
            Self::Lifted => "Exclusion temporaire levée",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Entry {
    pub(crate) id: u64,
    pub(crate) at: u64,
    pub(crate) kind: Kind,
    pub(crate) deadline: Deadline,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Observation {
    at: u64,
    deadline: Deadline,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Reading {
    id: u64,
    observation: Observation,
}

impl Reading {
    pub(crate) fn deadline(self) -> Deadline { self.observation.deadline }
}

pub(crate) struct Journal {
    started: u64,
    baseline: Option<Deadline>,
    waiting: VecDeque<Observation>,
    reading: Option<Reading>,
    next_id: u64,
    entries: VecDeque<Entry>,
}

impl Journal {
    pub(crate) fn new(started: u64, baseline: Deadline) -> Self {
        Self {
            started, baseline: Some(baseline), waiting: VecDeque::new(), reading: None,
            next_id: 0, entries: VecDeque::new(),
        }
    }

    pub(crate) fn current(&self, now: u64) -> bool {
        now >= self.started && now - self.started < LIFETIME
    }

    pub(crate) fn offer(&mut self, deadline: Deadline, at: u64) -> bool {
        if !self.current(at) { return false; }
        let latest = self.waiting.back().copied()
            .or_else(|| self.reading.map(|reading| reading.observation))
            .map(|observation| observation.deadline)
            .or(self.baseline);
        if latest == Some(deadline) { return false; }
        if self.waiting.len() == MAX_PENDING {
            // A gap separates the last sample from anything still in flight.
            self.invalidate_baseline();
        }
        let needs_drain = self.waiting.is_empty() && self.reading.is_none();
        self.waiting.push_back(Observation { at, deadline });
        needs_drain
    }

    pub(crate) fn invalidate_baseline(&mut self) {
        self.baseline = None;
        self.waiting.clear();
        self.reading = None;
    }

    pub(crate) fn begin(&mut self) -> Option<Reading> {
        if self.reading.is_some() { return None; }
        while self.waiting.front().is_some_and(|next| self.baseline == Some(next.deadline)) {
            self.waiting.pop_front();
        }
        let observation = self.waiting.pop_front()?;
        self.next_id = self.next_id.checked_add(1)?;
        let reading = Reading { id: self.next_id, observation };
        self.reading = Some(reading);
        Some(reading)
    }

    pub(crate) fn pending(&self, reading: Reading) -> bool { self.reading == Some(reading) }

    pub(crate) fn may_retry(&self, reading: Reading) -> bool {
        self.pending(reading) && self.waiting.is_empty()
    }

    pub(crate) fn finish(&mut self, reading: Reading, witness: Option<Deadline>) {
        if !self.pending(reading) { return; }
        self.reading = None;
        let Observation { at, deadline } = reading.observation;
        if witness != Some(deadline) || self.waiting.iter().any(|next| next.deadline == deadline) {
            // A later occurrence of the same value gives no proof of the earlier one.
            self.baseline = None;
            return;
        }
        let Some(previous) = self.baseline.replace(deadline) else { return; };
        let was_active = matches!(previous, Deadline::At(end) if end > at);
        let kind = match deadline {
            Deadline::At(end) if end > at => if was_active { Kind::Changed } else { Kind::Started },
            Deadline::Clear if was_active => Kind::Lifted,
            _ => return,
        };
        self.entries.push_front(Entry { id: reading.id, at, kind, deadline });
        self.entries.truncate(MAX_ENTRIES);
    }

    pub(crate) fn entries(&self, kind: Option<Kind>) -> impl Iterator<Item = Entry> + '_ {
        self.entries.iter().copied().filter(move |entry| kind.is_none_or(|kind| entry.kind == kind))
    }

    pub(crate) fn erase(&mut self, selection: &[u64]) {
        self.entries.retain(|entry| !selection.contains(&entry.id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(journal: &mut Journal, deadline: Deadline, at: u64) {
        assert!(journal.offer(deadline, at));
        let reading = journal.begin().unwrap();
        assert!(journal.may_retry(reading));
        journal.finish(reading, Some(deadline));
    }

    #[test]
    fn logs_only_witnessed_future_applications_changes_and_explicit_lifts() {
        let mut journal = Journal::new(1, Deadline::Clear);
        record(&mut journal, Deadline::At(5), 2);
        record(&mut journal, Deadline::At(7), 3);
        record(&mut journal, Deadline::Clear, 4);
        record(&mut journal, Deadline::At(8), 6);
        record(&mut journal, Deadline::Clear, 8);
        let kinds: Vec<_> = journal.entries(None).map(|entry| entry.kind).collect();
        assert_eq!(kinds, [Kind::Started, Kind::Lifted, Kind::Changed, Kind::Started]);
        assert!(!journal.offer(Deadline::Clear, 9));
        assert!(!journal.offer(Deadline::At(99), 1 + LIFETIME));
        assert!(!journal.current(0));
    }

    #[test]
    fn an_independent_snapshot_keeps_earlier_witnesses_but_a_later_repeated_value_does_not() {
        let mut journal = Journal::new(1, Deadline::Clear);
        let first = Deadline::At(10);
        let second = Deadline::At(20);
        assert!(journal.offer(first, 2));
        let reading = journal.begin().unwrap();
        assert!(!journal.offer(first, 3));
        assert!(!journal.offer(second, 4));
        journal.finish(reading, Some(first));
        let next = journal.begin().unwrap();
        journal.finish(next, Some(second));
        assert_eq!(journal.entries(None).map(|entry| entry.kind).collect::<Vec<_>>(), [Kind::Changed, Kind::Started]);

        assert!(journal.offer(first, 5));
        let reading = journal.begin().unwrap();
        assert!(!journal.offer(second, 6));
        assert!(!journal.offer(first, 7));
        journal.finish(reading, Some(first));
        let middle = journal.begin().unwrap();
        journal.finish(middle, Some(first));
        let latest = journal.begin().unwrap();
        journal.finish(latest, Some(first));
        assert_eq!(journal.entries(None).count(), 2);
        record(&mut journal, Deadline::Clear, 8);
        assert_eq!(journal.entries(None).next().unwrap().kind, Kind::Lifted);
    }

    #[test]
    fn malformed_changes_break_the_known_transition_chain() {
        let mut journal = Journal::new(1, Deadline::At(60));
        journal.invalidate_baseline();
        record(&mut journal, Deadline::Clear, 5);
        assert!(journal.entries(None).next().is_none());
        record(&mut journal, Deadline::At(70), 6);
        assert_eq!(journal.entries(None).next().unwrap().kind, Kind::Started);
    }

    #[test]
    fn overload_revokes_pending_reads_and_reestablishes_a_baseline_without_a_retrospective_change() {
        let mut journal = Journal::new(1, Deadline::Clear);
        assert!(journal.offer(Deadline::At(30), 2));
        let abandoned = journal.begin().unwrap();
        for end in 31..31 + MAX_PENDING as u64 {
            assert!(!journal.offer(Deadline::At(end), 3));
        }
        assert!(journal.offer(Deadline::At(90), 4));
        assert!(!journal.pending(abandoned));
        journal.finish(abandoned, Some(Deadline::At(30)));
        let current = journal.begin().unwrap();
        journal.finish(current, Some(Deadline::At(90)));
        assert_eq!(journal.entries(None).count(), 0);
        record(&mut journal, Deadline::Clear, 5);
        assert_eq!(journal.entries(None).next().unwrap().kind, Kind::Lifted);
    }

    #[test]
    fn retains_only_the_latest_24_transitions_and_erases_the_exact_selected_rows() {
        let mut journal = Journal::new(1, Deadline::Clear);
        for at in 2..40 {
            record(&mut journal, Deadline::At(at + 100), at);
        }
        assert_eq!(journal.entries(None).count(), MAX_ENTRIES);
        assert_eq!(journal.entries(Some(Kind::Started)).count(), 0);
        let erased = journal.entries(None).take(6).map(|entry| entry.id).collect::<Vec<_>>();
        let before = journal.entries(None).count();
        record(&mut journal, Deadline::Clear, 41);
        journal.erase(&erased);
        assert_eq!(journal.entries(None).count(), before - erased.len());
        assert_eq!(journal.entries(None).next().unwrap().kind, Kind::Lifted);
    }

    #[test]
    fn cache_and_gateway_timestamp_representations_compare_by_the_same_instant() {
        assert_eq!(Deadline::parse("2026-12-19T23:59:58.123456789-02:30"), Deadline::parse("2026-12-20T02:29:58.123Z"));
        assert!(Deadline::parse("2026-02-29T04:05:06Z").is_none());
    }
}
