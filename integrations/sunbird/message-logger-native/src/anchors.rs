/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeSet, VecDeque};

use crate::journal::CacheLimit;

pub(crate) const BATCH_SIZE: usize = 12;
const BACKLOG_LIMIT: usize = 72;
const SUPPRESSED_LIMIT: usize = 512;
const RETRY_AFTER: u64 = 5_000;

pub(crate) struct Anchors {
    budget: usize,
    queued: VecDeque<u64>,
    reading: Vec<u64>,
    misses: VecDeque<(u64, u64)>,
    suppressed: BTreeSet<u64>,
    capture_suspended: bool,
}

impl Default for Anchors {
    fn default() -> Self { Self::new(CacheLimit::DEFAULT) }
}

impl Anchors {
    pub(crate) fn new(limit: CacheLimit) -> Self {
        Self {
            budget: limit.capacity().min(BACKLOG_LIMIT), queued: VecDeque::new(), reading: Vec::new(), misses: VecDeque::new(),
            suppressed: BTreeSet::new(), capture_suspended: false,
        }
    }

    pub(crate) fn allows(&self, id: u64) -> bool {
        !self.capture_suspended && !self.suppressed.contains(&id)
    }

    pub(crate) fn suppress(&mut self, id: u64) {
        if self.suppressed.contains(&id) || self.capture_suspended { return; }
        if self.suppressed.len() == SUPPRESSED_LIMIT {
            self.capture_suspended = true;
            self.queued.clear();
        } else {
            self.suppressed.insert(id);
            self.queued.retain(|queued| *queued != id);
        }
    }

    pub(crate) fn offer(&mut self, id: u64, now: u64) -> bool {
        if !self.allows(id) { return false; }
        while self.misses.front().is_some_and(|(_, until)| *until <= now) {
            self.misses.pop_front();
        }
        if self.queued.contains(&id) || self.reading.contains(&id) || self.misses.iter().any(|(missing, _)| *missing == id) {
            return false;
        }
        let schedule = self.queued.is_empty() && self.reading.is_empty();
        if self.queued.len() >= self.budget { self.queued.pop_front(); }
        self.queued.push_back(id);
        schedule
    }

    pub(crate) fn take(&mut self) -> Option<Vec<u64>> {
        if !self.reading.is_empty() || self.queued.is_empty() { return None; }
        let count = self.queued.len().min(BATCH_SIZE);
        self.reading.extend(self.queued.drain(..count));
        Some(self.reading.clone())
    }

    pub(crate) fn finish(&mut self, accepted: &[u64], now: u64) -> bool {
        let retry = now.saturating_add(RETRY_AFTER);
        for id in self.reading.drain(..).filter(|id| !accepted.contains(id)) {
            self.misses.push_back((id, retry));
        }
        while self.misses.len() > self.budget { self.misses.pop_front(); }
        !self.queued.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_cache_limits_bound_queued_draws_and_misses_without_changing_the_batch_size() {
        for (limit, expected) in [(CacheLimit::Small, 32), (CacheLimit::Medium, 64), (CacheLimit::Large, 72)] {
            let mut anchors = Anchors::new(limit);
            for id in 1..=100 { anchors.offer(id, 100); }
            assert_eq!(anchors.queued.len(), expected);
            let first = anchors.take().unwrap();
            assert_eq!(first, (101 - expected as u64..101 - expected as u64 + BATCH_SIZE as u64).collect::<Vec<_>>());

            for id in 101..=200 { anchors.offer(id, 101); }
            assert_eq!(anchors.queued.len(), expected);
            assert_eq!(anchors.reading, first);
            assert!(anchors.finish(&[], 102));
            while anchors.take().is_some() { anchors.finish(&[], 102); }
            assert_eq!(anchors.misses.len(), expected);
            assert!(!anchors.offer(200, 104));
            assert!(anchors.offer(200, 5_102));
        }
    }

    #[test]
    fn repeated_draws_only_schedule_one_bounded_batch_and_cool_down_cache_misses() {
        let mut anchors = Anchors::default();
        assert!(anchors.offer(1, 100));
        for id in 1..=72 { assert!(!anchors.offer(id, 100)); }
        let first = anchors.take().unwrap();
        assert_eq!(first, (1..=12_u64).collect::<Vec<_>>());
        assert!(anchors.take().is_none());
        assert!(!anchors.offer(2, 101));
        assert!(anchors.finish(&[1, 3], 102));
        assert!(!anchors.offer(2, 103));
        for _ in 0..5 {
            assert_eq!(anchors.take().unwrap().len(), BATCH_SIZE);
            anchors.finish(&[], 104);
        }
        assert!(anchors.take().is_none());
        assert!(!anchors.offer(2, 200));
        assert!(anchors.offer(2, 5_102));
        assert_eq!(anchors.take().unwrap(), vec![2]);
    }

    #[test]
    fn targeted_redraws_of_retired_ids_cannot_be_used_as_new_render_evidence() {
        let mut anchors = Anchors::default();
        assert!(anchors.offer(4, 100));
        assert_eq!(anchors.take().unwrap(), vec![4]);
        anchors.suppress(4);
        assert!(!anchors.allows(4));
        anchors.finish(&[], 101);
        assert!(!anchors.offer(4, 10_000));
        assert!(anchors.offer(5, 10_000));
        for id in 6..=(SUPPRESSED_LIMIT as u64 + 6) { anchors.suppress(id); }
        assert!(!anchors.allows(5));
        assert!(anchors.take().is_none());
    }

    #[test]
    fn large_render_bursts_keep_recent_ids_and_never_displace_an_in_progress_lookup() {
        let mut anchors = Anchors::default();
        for id in 1..=200 { anchors.offer(id, 100); }
        assert_eq!(anchors.take().unwrap(), (129..=140).collect::<Vec<_>>());
        for id in 201..=300 { anchors.offer(id, 101); }
        assert!(!anchors.offer(129, 101));
        assert!(anchors.take().is_none());
        assert!(anchors.finish(&[129], 102));
        assert_eq!(anchors.take().unwrap(), (229..=240).collect::<Vec<_>>());
    }
}
