/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::VecDeque;

pub(crate) const BATCH_SIZE: usize = 12;
const QUEUE_LIMIT: usize = 72;
const MISSES_LIMIT: usize = 72;
const RETRY_AFTER: u64 = 5_000;

#[derive(Default)]
pub(crate) struct Anchors {
    queued: VecDeque<u64>,
    reading: Vec<u64>,
    misses: VecDeque<(u64, u64)>,
}

impl Anchors {
    pub(crate) fn offer(&mut self, id: u64, now: u64) -> bool {
        while self.misses.front().is_some_and(|(_, until)| *until <= now) {
            self.misses.pop_front();
        }
        if self.queued.contains(&id) || self.reading.contains(&id) || self.misses.iter().any(|(missing, _)| *missing == id) {
            return false;
        }
        let schedule = self.queued.is_empty() && self.reading.is_empty();
        if self.queued.len() >= QUEUE_LIMIT { self.queued.pop_front(); }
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
        while self.misses.len() > MISSES_LIMIT { self.misses.pop_front(); }
        !self.queued.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
