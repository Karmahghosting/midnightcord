/* SPDX-License-Identifier: GPL-3.0-or-later */

const DOUBLE_CLICK_MS: u64 = 500;

#[derive(Default)]
pub(crate) struct JoinRequests {
    previous: Option<Request>,
}

#[derive(Clone, Copy)]
struct Request {
    account: u64,
    channel: u64,
    at: u64,
}

impl JoinRequests {
    pub(crate) fn reset(&mut self) {
        self.previous = None;
    }

    pub(crate) fn allows(&mut self, account: Option<u64>, channel: u64, now: u64) -> bool {
        let Some(account) = account.filter(|&account| account != 0 && channel != 0) else {
            self.reset();
            return true;
        };

        let second = self.previous.take().is_some_and(|request| {
            request.account == account
                && request.channel == channel
                && now
                    .checked_sub(request.at)
                    .is_some_and(|elapsed| elapsed <= DOUBLE_CLICK_MS)
        });
        if !second {
            self.previous = Some(Request { account, channel, at: now });
        }
        second
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_one_same_channel_pair_within_five_hundred_milliseconds() {
        let mut requests = JoinRequests::default();
        assert!(!requests.allows(Some(1), 2, 1_000));
        assert!(requests.allows(Some(1), 2, 1_500));
        assert!(!requests.allows(Some(1), 2, 1_501));
    }

    #[test]
    fn expires_old_requests_and_rearms_after_a_clock_rollback() {
        let mut requests = JoinRequests::default();
        assert!(!requests.allows(Some(1), 2, 1_000));
        assert!(!requests.allows(Some(1), 2, 1_501));
        assert!(!requests.allows(Some(1), 2, 900));
        assert!(requests.allows(Some(1), 2, 901));
    }

    #[test]
    fn requires_consecutive_requests_for_the_same_channel_and_account() {
        let mut requests = JoinRequests::default();
        assert!(!requests.allows(Some(1), 2, 1_000));
        assert!(!requests.allows(Some(1), 3, 1_100));
        assert!(!requests.allows(Some(1), 2, 1_200));
        assert!(!requests.allows(Some(4), 2, 1_300));
        assert!(requests.allows(Some(4), 2, 1_400));
    }

    #[test]
    fn clears_armed_state_and_leaves_incomplete_context_to_discord() {
        let mut requests = JoinRequests::default();
        assert!(!requests.allows(Some(1), 2, 1_000));
        assert!(requests.allows(None, 2, 1_100));
        assert!(!requests.allows(Some(1), 2, 1_200));
        assert!(requests.allows(Some(1), 0, 1_250));
        assert!(!requests.allows(Some(1), 2, 1_280));
        requests.reset();
        assert!(!requests.allows(Some(1), 2, 1_300));
    }
}
