/* SPDX-License-Identifier: GPL-3.0-or-later */

// The SDK applies the tweak for as long as its Held resource lives. Never carry a
// previous account's grant across an asynchronous cache read or account change.
#[derive(Clone, Copy)]
pub struct Ticket {
    revision: u64,
    pub account: u64,
}

pub struct Gate<H> {
    revision: u64,
    held: Option<(u64, H)>,
}

impl<H> Gate<H> {
    pub const fn new() -> Self {
        Self { revision: 0, held: None }
    }

    pub fn reset(&mut self, enabled: bool, foreground: Option<u64>) -> Option<Ticket> {
        self.revision = self.revision.wrapping_add(1);
        self.held = None;
        let account = foreground.filter(|&id| enabled && id != 0)?;
        Some(Ticket { revision: self.revision, account })
    }

    pub fn complete<E>(
        &mut self,
        ticket: Ticket,
        foreground: Option<u64>,
        premium: Option<i64>,
        acquire: impl FnOnce() -> Result<H, E>,
    ) -> Result<(), E> {
        if ticket.revision != self.revision {
            return Ok(());
        }
        self.observe(foreground, ticket.account, premium, acquire)
    }

    pub fn observe<E>(
        &mut self,
        foreground: Option<u64>,
        user: u64,
        premium: Option<i64>,
        acquire: impl FnOnce() -> Result<H, E>,
    ) -> Result<(), E> {
        if self.held.as_ref().is_some_and(|(owner, _)| Some(*owner) != foreground) {
            self.held = None;
        }
        if user == 0 || foreground != Some(user) {
            return Ok(());
        }

        // A live update for the selected account supersedes any pending cache result.
        self.revision = self.revision.wrapping_add(1);
        if !matches!(premium, Some(1..=3)) {
            self.held = None;
        } else if self.held.is_none() {
            self.held = Some((user, acquire()?));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::Gate;

    fn take() -> Result<u32, &'static str> { Ok(7) }
    fn unexpected() -> Result<u32, &'static str> { panic!("unexpected native activation") }

    #[test]
    fn only_a_verified_premium_account_can_acquire_the_tweak() {
        let mut gate = Gate::new();
        for tier in [None, Some(-1), Some(0), Some(4), Some(i64::MAX)] {
            let ticket = gate.reset(true, Some(10)).unwrap();
            gate.complete(ticket, Some(10), tier, unexpected).unwrap();
            assert!(gate.held.is_none());
        }
        for tier in 1..=3 {
            let ticket = gate.reset(true, Some(10)).unwrap();
            gate.complete(ticket, Some(10), Some(tier), take).unwrap();
            assert_eq!(gate.held, Some((10, 7)));
        }
        assert!(gate.reset(true, None).is_none());
        assert!(gate.reset(true, Some(0)).is_none());
        assert!(gate.held.is_none());
    }

    #[test]
    fn ignores_background_events_and_releases_immediately_on_loss_of_nitro() {
        let mut gate = Gate::new();
        gate.observe(Some(10), 20, Some(2), unexpected).unwrap();
        gate.observe(Some(10), 10, Some(2), take).unwrap();
        gate.observe(Some(10), 20, Some(0), unexpected).unwrap();
        gate.observe(Some(10), 10, Some(1), unexpected).unwrap();
        assert_eq!(gate.held, Some((10, 7)));
        gate.observe(Some(10), 10, Some(0), unexpected).unwrap();
        assert!(gate.held.is_none());
    }

    #[test]
    fn switches_and_disabling_cancel_older_cache_reads_even_after_switching_back() {
        let mut gate = Gate::new();
        let initial = gate.reset(true, Some(10)).unwrap();
        let other = gate.reset(true, Some(20)).unwrap();
        let latest = gate.reset(true, Some(10)).unwrap();
        gate.complete(initial, Some(10), Some(2), unexpected).unwrap();
        gate.complete(other, Some(20), Some(2), unexpected).unwrap();
        assert!(gate.reset(false, Some(10)).is_none());
        gate.complete(latest, Some(10), Some(2), unexpected).unwrap();
        assert!(gate.held.is_none());

        let pending = gate.reset(true, Some(10)).unwrap();
        gate.complete(pending, Some(20), Some(2), unexpected).unwrap();
        gate.observe(Some(20), 20, Some(2), take).unwrap();
        assert!(gate.reset(false, Some(20)).is_none());
        assert!(gate.held.is_none());
    }

    #[test]
    fn a_newer_live_result_wins_and_an_unsupported_host_never_gets_a_fallback() {
        let mut gate = Gate::new();
        let pending = gate.reset(true, Some(10)).unwrap();
        gate.observe(Some(10), 10, None, unexpected).unwrap();
        gate.complete(pending, Some(10), Some(2), unexpected).unwrap();
        assert!(gate.held.is_none());
        assert_eq!(gate.observe(Some(10), 10, Some(2), || Err("unsupported")), Err("unsupported"));
        assert!(gate.held.is_none());
    }
}
