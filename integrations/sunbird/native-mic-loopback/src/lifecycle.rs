/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

const LIMIT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub(crate) enum Phase { Starting, Playing, Stopping, Stopped, Failed }

impl Phase {
    pub(crate) fn text(self) -> &'static str {
        match self {
            Self::Starting => "starting", Self::Playing => "playing", Self::Stopping => "stopping",
            Self::Stopped => "stopped", Self::Failed => "failed",
        }
    }
}

pub(crate) struct Lease {
    pub(crate) id: u64,
    deadline: Instant,
    phase: AtomicU8,
}

impl Lease {
    pub(crate) fn new(id: u64, started: Instant) -> Self {
        Self { id, deadline: started + LIMIT, phase: AtomicU8::new(Phase::Starting as u8) }
    }

    pub(crate) fn phase(&self) -> Phase {
        match self.phase.load(Ordering::Acquire) {
            value if value == Phase::Starting as u8 => Phase::Starting,
            value if value == Phase::Playing as u8 => Phase::Playing,
            value if value == Phase::Stopping as u8 => Phase::Stopping,
            value if value == Phase::Stopped as u8 => Phase::Stopped,
            _ => Phase::Failed,
        }
    }

    pub(crate) fn can_start(&self, now: Instant) -> bool {
        now < self.deadline && self.phase() == Phase::Starting
    }

    pub(crate) fn can_play(&self, now: Instant) -> bool {
        now < self.deadline && self.phase() == Phase::Playing
    }

    pub(crate) fn started(&self, now: Instant) -> bool {
        now < self.deadline && self.phase.compare_exchange(
            Phase::Starting as u8, Phase::Playing as u8, Ordering::AcqRel, Ordering::Acquire,
        ).is_ok()
    }

    pub(crate) fn stop(&self) {
        self.transition(Phase::Stopping, |current| current <= Phase::Playing as u8);
    }

    pub(crate) fn failed(&self) {
        self.transition(Phase::Failed, |current| current <= Phase::Playing as u8);
    }

    pub(crate) fn finish(&self) {
        self.transition(Phase::Stopped, |current| current != Phase::Failed as u8);
    }

    fn transition(&self, phase: Phase, can_change: impl Fn(u8) -> bool) {
        let mut current = self.phase.load(Ordering::Acquire);
        while can_change(current) {
            match self.phase.compare_exchange_weak(current, phase as u8, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => return,
                Err(actual) => current = actual,
            }
        }
    }
}

pub(crate) fn parse_id(input: &[u8]) -> Option<u64> {
    if input.is_empty() || input.len() > 20 { return None; }
    let text = std::str::from_utf8(input).ok()?;
    text.parse::<u64>().ok().filter(|&value| value != 0 && value.to_string() == text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_and_timeout_prevent_late_audio() {
        let time = Instant::now();
        let lease = Lease::new(5, time);
        assert_eq!(lease.id, 5);
        assert!(lease.can_start(time));
        assert!(!lease.can_play(time));
        assert!(lease.started(time));
        assert!(lease.can_play(time));
        assert!(!lease.can_play(time + LIMIT));
        lease.stop();
        assert_eq!(lease.phase(), Phase::Stopping);
        assert!(!lease.started(time));
        assert!(!lease.can_play(time));
        lease.finish();
        assert_eq!(lease.phase().text(), "stopped");
        let unopened = Lease::new(6, time);
        assert!(!unopened.can_start(time + LIMIT));
        assert!(!unopened.started(time + LIMIT));
    }

    #[test]
    fn device_failure_interrupts_playback_and_survives_cleanup() {
        let time = Instant::now();
        let lease = Lease::new(1, time);
        assert!(lease.started(time));
        lease.failed();
        assert!(!lease.can_play(time));
        lease.stop();
        lease.finish();
        assert_eq!(lease.phase(), Phase::Failed);
    }

    #[test]
    fn accepts_canonical_session_ids_only() {
        assert_eq!(parse_id(b"123"), Some(123));
        for rejected in [b"0".as_slice(), b"010", b"+4", b" 4", b"4\n", b"18446744073709551616", b""] {
            assert!(parse_id(rejected).is_none());
        }
    }
}
