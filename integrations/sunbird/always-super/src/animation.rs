/* SPDX-License-Identifier: GPL-3.0-or-later */

/// This action is a one-off Discord accessibility choice. Never serialize it as a
/// plugin preference, reapply it on startup, or derive it from a numeric limit.
#[derive(Default)]
pub struct Consent {
    epoch: u64,
    pending: Option<(u64, u64)>,
    submitted: bool,
}

impl Consent {
    pub fn invalidate(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.pending = None;
        self.submitted = false;
    }

    pub fn start(&mut self, account: u64) -> Option<u64> {
        if account == 0 || self.pending.is_some() {
            return None;
        }
        self.invalidate();
        self.pending = Some((account, self.epoch));
        Some(self.epoch)
    }

    pub fn confirm(&mut self, ticket: u64, account: Option<u64>, choice: Option<u32>) -> Option<bool> {
        let (expected, active) = self.pending?;
        if self.submitted || ticket != active || account != Some(expected) {
            return None;
        }
        self.submitted = true;
        match choice {
            Some(1) => Some(false),
            Some(2) => Some(true),
            _ => None,
        }
    }

    pub fn finish(&mut self, ticket: u64) -> bool {
        if self.pending.is_some_and(|(_, active)| active == ticket) {
            self.invalidate();
            return true;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_write_on_open_cancel_dismissal_or_unknown_choice() {
        let mut consent = Consent::default();
        assert_eq!(consent.start(0), None);
        for choice in [None, Some(0), Some(3), Some(u32::MAX)] {
            let ticket = consent.start(10).unwrap();
            assert_eq!(consent.start(10), None);
            assert_eq!(consent.confirm(ticket, Some(10), choice), None);
            assert!(consent.finish(ticket));
        }
    }

    #[test]
    fn rejects_a_different_account_and_stale_dialogs_after_switching_back() {
        let mut consent = Consent::default();
        let stale = consent.start(10).unwrap();
        assert_eq!(consent.confirm(stale, None, Some(2)), None);
        assert_eq!(consent.confirm(stale, Some(11), Some(1)), None);
        consent.invalidate();
        let active = consent.start(10).unwrap();
        assert_eq!(consent.confirm(stale, Some(10), Some(2)), None);
        assert!(!consent.finish(stale));
        assert_eq!(consent.confirm(active, Some(10), Some(1)), Some(false));
        assert_eq!(consent.confirm(active, Some(10), Some(2)), None);
        assert_eq!(consent.start(10), None);
        assert!(consent.finish(active));
        assert_eq!(consent.confirm(active, Some(10), Some(2)), None);
        let enable = consent.start(10).unwrap();
        assert_eq!(consent.confirm(enable, Some(10), Some(2)), Some(true));
    }
}
