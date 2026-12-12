/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::stats::{Tracker, is_id};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct MenuOffer {
    account: u64,
    user: u64,
}

impl MenuOffer {
    pub(crate) fn for_user(tracker: &Tracker, account: Option<u64>, user: u64, now: u64) -> Option<Self> {
        let account = account.filter(|&account| is_id(account))?;
        if !is_id(user) || user == account || tracker.preview_seconds(account, user, now) == 0 {
            return None;
        }
        Some(Self { account, user })
    }

    pub(crate) fn accepts(self, account: u64, user: u64) -> bool {
        self.account == account && self.user == user
    }
}

pub(crate) fn active_tick(requested: u64, tag: u32, owner: u64, current_owner: u64) -> bool {
    requested == u64::from(tag) && owner == current_owner
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stats::{Location, MAX_TOTALS, Room, Totals, Update};

    const ACCOUNT: u64 = 123456789012345678;
    const PEER: u64 = 223456789012345678;
    const OTHER: u64 = 323456789012345678;

    #[test]
    fn only_a_known_users_time_is_offered_and_bound_to_the_same_account() {
        let saved = Totals::from_pairs(ACCOUNT, [(PEER, 5_000)]).unwrap();
        let tracker = Tracker::new(Some(ACCOUNT), saved);
        assert!(MenuOffer::for_user(&tracker, None, PEER, 1_000).is_none());
        assert!(MenuOffer::for_user(&tracker, Some(ACCOUNT), ACCOUNT, 1_000).is_none());
        assert!(MenuOffer::for_user(&tracker, Some(OTHER), PEER, 1_000).is_none());
        assert!(MenuOffer::for_user(&tracker, Some(ACCOUNT), OTHER, 1_000).is_none());
        let offer = MenuOffer::for_user(&tracker, Some(ACCOUNT), PEER, 1_000).unwrap();
        assert!(offer.accepts(ACCOUNT, PEER));
        assert!(!offer.accepts(OTHER, PEER));
        assert!(!offer.accepts(ACCOUNT, OTHER));
    }

    #[test]
    fn offers_a_live_duration_before_the_next_persistence_tick() {
        let mut tracker = Tracker::new(Some(ACCOUNT), Totals::default());
        let room = Room { channel: 423456789012345678, guild: Some(723456789012345678) };
        tracker.ready(ACCOUNT, 1);
        tracker.observe(1_000, &[
            Update { user: ACCOUNT, device: Some(1), location: Location::Joined(room) },
            Update { user: PEER, device: None, location: Location::Joined(room) },
        ]);
        assert_eq!(tracker.seconds(ACCOUNT, PEER), 0);
        assert!(MenuOffer::for_user(&tracker, Some(ACCOUNT), PEER, 1_999).is_none());
        assert!(MenuOffer::for_user(&tracker, Some(ACCOUNT), PEER, 2_000).is_some());
        // Visibility is read-only. The first regular tick still accrues the same one second.
        assert_eq!(tracker.seconds(ACCOUNT, PEER), 0);
        tracker.advance(2_000);
        assert_eq!(tracker.seconds(ACCOUNT, PEER), 1);
    }

    #[test]
    fn does_not_offer_a_duration_that_the_tracker_cannot_accrue() {
        let room = Room { channel: 423456789012345678, guild: Some(723456789012345678) };
        let started = [
            Update { user: ACCOUNT, device: Some(1), location: Location::Joined(room) },
            Update { user: PEER, device: None, location: Location::Joined(room) },
        ];
        let totals = Totals::from_pairs(ACCOUNT, (OTHER..).take(MAX_TOTALS).map(|id| (id, 1_000))).unwrap();
        let mut capped = Tracker::new(Some(ACCOUNT), totals);
        capped.ready(ACCOUNT, 1);
        capped.observe(1_000, &started);
        assert!(MenuOffer::for_user(&capped, Some(ACCOUNT), PEER, 5_000).is_none());
        assert!(MenuOffer::for_user(&capped, Some(ACCOUNT), OTHER, 5_000).is_some());

        let mut stale = Tracker::new(Some(ACCOUNT), Totals::default());
        stale.ready(ACCOUNT, 1);
        stale.observe(1_000, &started);
        assert!(MenuOffer::for_user(&stale, Some(ACCOUNT), PEER, 121_001).is_none());
    }

    #[test]
    fn view_updates_observe_the_exact_open_dialog_and_owner() {
        assert!(active_tick(10, 10, ACCOUNT, ACCOUNT));
        assert!(!active_tick(9, 10, ACCOUNT, ACCOUNT));
        assert!(!active_tick(10, 10, ACCOUNT, OTHER));
    }
}
