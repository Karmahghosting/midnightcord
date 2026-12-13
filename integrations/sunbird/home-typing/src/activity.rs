/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeMap;

const MAX_ACTIVE: usize = 96;
const TYPING_MS: u64 = 10_000;
const CLOCK_TOLERANCE_MS: u64 = 2_000;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Typer {
    pub(crate) channel: u64,
    pub(crate) user: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Check {
    pub(crate) peer: Typer,
    id: u64,
    until: u64,
}

#[derive(Default)]
pub(crate) struct Activity {
    next_id: u64,
    pending: BTreeMap<Typer, Check>,
    active: BTreeMap<Typer, u64>,
}

impl Activity {
    pub(crate) fn begin(&mut self, account: u64, peer: Typer, timestamp: u64, now: u64) -> Option<Check> {
        if peer.channel == 0 || peer.user == 0 || peer.user == account || timestamp == 0 {
            return None;
        }
        let started = timestamp.checked_mul(1_000)?;
        let until = started.min(now).saturating_add(TYPING_MS);
        if started > now.saturating_add(CLOCK_TOLERANCE_MS) || until <= now
            || self.active.get(&peer).is_some_and(|active| *active >= until)
            || self.pending.contains_key(&peer)
        {
            return None;
        }
        self.next_id = self.next_id.checked_add(1)?;
        let check = Check { peer, id: self.next_id, until };
        self.pending.insert(peer, check);
        Some(check)
    }

    pub(crate) fn finish(&mut self, check: Check, verified: bool, now: u64) {
        if self.pending.get(&check.peer) != Some(&check) { return; }
        self.pending.remove(&check.peer);
        if !verified || check.until <= now { return; }
        self.expire(now);
        if self.active.len() < MAX_ACTIVE || self.active.contains_key(&check.peer) {
            self.active.insert(check.peer, check.until);
        }
    }

    pub(crate) fn stop(&mut self, peer: Typer) {
        self.pending.remove(&peer);
        self.active.remove(&peer);
    }

    pub(crate) fn remove_channel(&mut self, channel: u64) {
        self.pending.retain(|peer, _| peer.channel != channel);
        self.active.retain(|peer, _| peer.channel != channel);
    }

    pub(crate) fn expire(&mut self, now: u64) {
        self.active.retain(|_, until| *until > now);
    }

    pub(crate) fn next_expiration(&self) -> Option<u64> { self.active.values().min().copied() }

    pub(crate) fn reset(&mut self) {
        self.pending.clear();
        self.active.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::{Activity, Typer};

    const ACCOUNT: u64 = 1;
    const ALICE: Typer = Typer { channel: 2, user: 3 };
    const BOB: Typer = Typer { channel: 2, user: 4 };
    const NOW: u64 = 100_000;

    #[test]
    fn only_a_fresh_verified_other_account_can_light_the_indicator() {
        let mut activity = Activity::default();
        for timestamp in [0, 90, 103, u64::MAX] {
            assert!(activity.begin(ACCOUNT, ALICE, timestamp, NOW).is_none());
        }
        assert!(activity.begin(ACCOUNT, Typer { user: ACCOUNT, ..ALICE }, 100, NOW).is_none());
        let check = activity.begin(ACCOUNT, ALICE, 100, NOW).unwrap();
        assert!(activity.begin(ACCOUNT, ALICE, 100, NOW).is_none());
        activity.finish(check, false, NOW);
        assert!(activity.next_expiration().is_none());
        let check = activity.begin(ACCOUNT, ALICE, 100, NOW).unwrap();
        activity.finish(check, true, NOW);
        assert_eq!(activity.next_expiration(), Some(110_000));
        activity.expire(110_000);
        assert!(activity.next_expiration().is_none());
    }

    #[test]
    fn a_send_stops_only_its_author_and_blocks_late_proof() {
        let mut activity = Activity::default();
        let alice = activity.begin(ACCOUNT, ALICE, 100, NOW).unwrap();
        activity.finish(alice, true, NOW);
        let bob = activity.begin(ACCOUNT, BOB, 100, NOW).unwrap();
        activity.stop(BOB);
        activity.finish(bob, true, NOW);
        assert_eq!(activity.next_expiration(), Some(110_000));
        activity.stop(ALICE);
        assert!(activity.next_expiration().is_none());
    }

    #[test]
    fn channel_removal_and_account_changes_invalidate_in_flight_proof() {
        let mut activity = Activity::default();
        let stale_room = activity.begin(ACCOUNT, ALICE, 100, NOW).unwrap();
        activity.remove_channel(ALICE.channel);
        activity.finish(stale_room, true, NOW);
        assert!(activity.next_expiration().is_none());
        let stale_account = activity.begin(ACCOUNT, ALICE, 100, NOW).unwrap();
        activity.reset();
        let fresh = activity.begin(ACCOUNT, ALICE, 100, NOW).unwrap();
        activity.finish(stale_account, true, NOW);
        assert!(activity.next_expiration().is_none());
        activity.finish(fresh, true, NOW);
        assert_eq!(activity.next_expiration(), Some(110_000));
    }
}
