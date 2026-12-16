/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::HashMap;

const MAX_ROWS: usize = 512;
const MAX_TYPERS_PER_ROW: usize = 16;
const TYPING_MS: u64 = 10_000;
const CLOCK_TOLERANCE_MS: u64 = 2_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Scope {
    pub account: u64,
    pub guild: u64,
}

#[derive(Default)]
pub(crate) struct Activity {
    scope: Option<Scope>,
    rows: HashMap<u64, Vec<(u64, u64)>>,
}

impl Activity {
    pub fn set_scope(&mut self, next: Option<Scope>) -> bool {
        if self.scope == next {
            return false;
        }
        self.scope = next;
        self.rows.clear();
        true
    }

    pub fn register_row(&mut self, scope: Scope, channel: u64) {
        if self.scope == Some(scope) && channel != 0 && self.rows.len() < MAX_ROWS {
            self.rows.entry(channel).or_default();
        }
    }

    pub fn has_row(&self, scope: Scope, channel: u64) -> bool {
        self.scope == Some(scope) && self.rows.contains_key(&channel)
    }

    pub fn is_active(&self, scope: Scope, channel: u64, now: u64, allowed: impl Fn(u64) -> bool) -> bool {
        self.scope == Some(scope)
            && self.rows.get(&channel).is_some_and(|users| users.iter().any(|&(user, end)| end > now && allowed(user)))
    }

    pub fn forget(&mut self, allowed: impl Fn(u64) -> bool) -> Vec<u64> {
        self.rows.iter_mut().filter_map(|(&channel, users)| {
            let before = users.len();
            users.retain(|&(user, _)| allowed(user));
            (users.len() != before).then_some(channel)
        }).collect()
    }

    // True requests a redraw only when recording a new visible indicator.
    pub fn typing(&mut self, scope: Scope, channel: u64, author: u64, seconds: u64, now: u64) -> bool {
        if self.scope != Some(scope) || author == 0 || author == scope.account || seconds == 0 {
            return false;
        }
        let Some(started) = seconds.checked_mul(1_000) else { return false };
        if started > now.saturating_add(CLOCK_TOLERANCE_MS) {
            return false;
        }
        let until = started.min(now).saturating_add(TYPING_MS);
        if until <= now {
            return false;
        }
        let Some(users) = self.rows.get_mut(&channel) else { return false };
        users.retain(|&(_, end)| end > now);
        let was_empty = users.is_empty();
        if let Some((_, end)) = users.iter_mut().find(|(id, _)| *id == author) {
            *end = (*end).max(until);
        } else if users.len() < MAX_TYPERS_PER_ROW {
            users.push((author, until));
        }
        was_empty
    }

    pub fn sent(&mut self, scope: Scope, channel: u64, author: u64, now: u64) -> bool {
        if self.scope != Some(scope) {
            return false;
        }
        let Some(users) = self.rows.get_mut(&channel) else { return false };
        let had_users = !users.is_empty();
        users.retain(|&(id, end)| id != author && end > now);
        had_users && users.is_empty()
    }

    pub fn expire(&mut self, now: u64) -> Vec<u64> {
        self.rows.iter_mut().filter_map(|(&channel, users)| {
            let had_users = !users.is_empty();
            users.retain(|&(_, end)| end > now);
            (had_users && users.is_empty()).then_some(channel)
        }).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCOPE: Scope = Scope { account: 1, guild: 2 };
    const NOW: u64 = 100_000;

    fn seen_row() -> Activity {
        let mut activity = Activity::default();
        activity.set_scope(Some(SCOPE));
        activity.register_row(SCOPE, 3);
        activity
    }

    #[test]
    fn only_observed_rows_and_other_authors_can_start_typing() {
        let mut activity = seen_row();
        assert!(activity.has_row(SCOPE, 3));
        assert!(!activity.has_row(SCOPE, 4));
        assert!(!activity.has_row(Scope { guild: 10, ..SCOPE }, 3));
        assert!(!activity.typing(SCOPE, 4, 5, 100, NOW));
        assert!(!activity.typing(SCOPE, 3, 0, 100, NOW));
        assert!(!activity.typing(SCOPE, 3, SCOPE.account, 100, NOW));
        assert!(activity.typing(SCOPE, 3, 5, 100, NOW));
        assert!(!activity.typing(SCOPE, 3, 5, 100, NOW));
        assert!(activity.is_active(SCOPE, 3, NOW, |_| true));
    }

    #[test]
    fn sending_clears_just_that_author_in_that_channel() {
        let mut activity = seen_row();
        assert!(activity.typing(SCOPE, 3, 5, 100, NOW));
        assert!(!activity.typing(SCOPE, 3, 6, 100, NOW));
        assert!(!activity.sent(SCOPE, 4, 5, NOW));
        assert!(!activity.sent(SCOPE, 3, 7, NOW));
        assert!(!activity.sent(SCOPE, 3, 5, NOW));
        assert!(activity.sent(SCOPE, 3, 6, NOW));
        assert!(!activity.is_active(SCOPE, 3, NOW, |_| true));
    }

    #[test]
    fn observed_typing_expires_and_timestamps_cannot_spoof_its_duration() {
        let mut activity = seen_row();
        for invalid in [0, 89, 103, u64::MAX] {
            assert!(!activity.typing(SCOPE, 3, 5, invalid, NOW));
        }
        assert!(activity.typing(SCOPE, 3, 5, 95, NOW));
        assert!(!activity.typing(SCOPE, 3, 5, 100, NOW));
        assert!(!activity.typing(SCOPE, 3, 5, 98, NOW));
        assert!(activity.expire(109_999).is_empty());
        assert!(!activity.is_active(SCOPE, 3, 110_000, |_| true));
        assert_eq!(activity.expire(110_000), [3]);
        assert!(activity.expire(120_000).is_empty());
        assert!(activity.typing(SCOPE, 3, 5, 122, 120_000));
        assert_eq!(activity.expire(130_000), [3]);
    }

    #[test]
    fn account_and_guild_switches_clear_observations_and_activity() {
        let mut activity = seen_row();
        assert!(activity.typing(SCOPE, 3, 5, 100, NOW));
        assert!(!activity.set_scope(Some(SCOPE)));
        let other = Scope { account: 6, ..SCOPE };
        assert!(activity.set_scope(Some(other)));
        assert!(!activity.is_active(other, 3, NOW, |_| true));
        assert!(!activity.typing(other, 3, 5, 100, NOW));
        activity.register_row(other, 3);
        assert!(!activity.typing(SCOPE, 3, 5, 100, NOW));
        assert!(activity.typing(other, 3, 5, 100, NOW));
        let different_guild = Scope { guild: 7, ..other };
        assert!(activity.set_scope(Some(different_guild)));
        assert!(!activity.is_active(different_guild, 3, NOW, |_| true));
        assert!(activity.set_scope(None));
    }

    #[test]
    fn background_bursts_cannot_grow_the_tracker_past_its_limits() {
        let mut activity = seen_row();
        for channel in 100..2_000 {
            activity.register_row(SCOPE, channel);
            for author in 10..40 {
                activity.typing(SCOPE, channel, author, 100, NOW);
            }
        }
        assert_eq!(activity.rows.len(), MAX_ROWS);
        assert!(activity.rows.values().all(|users| users.len() <= MAX_TYPERS_PER_ROW));
        assert!(!activity.is_active(SCOPE, 1_999, NOW, |_| true));
    }

    #[test]
    fn filtering_counts_only_allowed_typers_and_redraws_when_an_author_is_removed() {
        let mut activity = seen_row();
        activity.typing(SCOPE, 3, 5, 100, NOW);
        activity.typing(SCOPE, 3, 6, 100, NOW);
        assert!(activity.is_active(SCOPE, 3, NOW, |_| true));
        assert!(!activity.is_active(SCOPE, 3, NOW, |_| false));
        assert!(activity.is_active(SCOPE, 3, NOW, |id| id == 5));
        assert_eq!(activity.forget(|id| id != 5), [3]);
        assert!(!activity.is_active(SCOPE, 3, NOW, |id| id == 5));
        assert!(activity.is_active(SCOPE, 3, NOW, |id| id == 6));
        assert!(activity.forget(|id| id != 5).is_empty());
    }
}
