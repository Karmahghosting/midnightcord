/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::discord_timestamp::parse_timestamp;

const COUNTDOWN_WINDOW_MS: u64 = 10 * 60_000;
const VERIFY_INTERVAL_MS: u64 = 5_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Deadline {
    pub(crate) millis: u64,
    text: [u8; 35],
    len: usize,
}

impl Deadline {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let (millis, _) = parse_timestamp(text)?;
        let mut bytes = [0; 35];
        bytes.get_mut(..text.len())?.copy_from_slice(text.as_bytes());
        Some(Self { millis, text: bytes, len: text.len() })
    }

    pub(crate) fn date(self) -> String {
        let text = std::str::from_utf8(&self.text[..self.len])
            .expect("validated Discord timestamp");
        let zone = if text.ends_with('Z') || text.ends_with("+00:00") {
            "UTC".to_owned()
        } else {
            format!("UTC{}", &text[self.len - 6..])
        };
        format!("{}/{}/{} à {} {zone}", &text[8..10], &text[5..7], &text[..4], &text[11..19])
    }

    pub(crate) fn seconds_left(self, now: u64) -> Option<u64> {
        self.millis.checked_sub(now).filter(|&value| value != 0).map(|millis| millis.div_ceil(1000))
    }

    pub(crate) fn remaining(self, now: u64) -> Option<String> {
        let seconds = self.seconds_left(now)?;
        Some([
            (seconds / 86_400, "j"),
            (seconds / 3600 % 24, "h"),
            (seconds / 60 % 60, "min"),
            (seconds % 60, "s"),
        ].into_iter().filter(|(value, _)| *value != 0)
            .map(|(value, unit)| format!("{value} {unit}"))
            .collect::<Vec<_>>().join(" "))
    }

    pub(crate) fn revoked_for(self, author: u64, updated_author: Option<u64>, updated: Option<Self>) -> bool {
        match updated_author {
            None => true,
            Some(id) => id == author && !updated.is_some_and(|deadline| deadline.millis == self.millis),
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) struct CountdownClock {
    closes_at: u64,
    pub(crate) seen_at: u64,
    verified_at: u64,
}

impl CountdownClock {
    pub(crate) fn new(end: Deadline, now: u64) -> Option<Self> {
        let closes_at = end.millis.min(now.saturating_add(COUNTDOWN_WINDOW_MS));
        (now < closes_at).then_some(Self { closes_at, seen_at: now, verified_at: now })
    }

    pub(crate) fn sleep_for(self, now: u64) -> Option<u32> {
        (self.seen_at..self.closes_at).contains(&now).then(|| (self.closes_at - now).min(1000) as u32)
    }

    pub(crate) fn needs_proof(self) -> bool {
        self.seen_at - self.verified_at >= VERIFY_INTERVAL_MS
    }

    pub(crate) fn observe(&mut self, now: u64, verified: bool) -> Option<()> {
        self.sleep_for(now)?;
        self.seen_at = now;
        if verified { self.verified_at = now; }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::{COUNTDOWN_WINDOW_MS, CountdownClock, Deadline, VERIFY_INTERVAL_MS};

    #[test]
    fn reports_the_offset_and_does_not_shift_the_local_calendar() {
        let offset = Deadline::parse("2026-12-19T23:59:58.123456789-02:30").unwrap();
        assert_eq!(offset.date(), "19/12/2026 à 23:59:58 UTC-02:30");
        let utc = Deadline::parse("2026-12-20T02:29:58.123+00:00").unwrap();
        assert_eq!(utc.date(), "20/12/2026 à 02:29:58 UTC");
        assert_eq!(offset.millis, utc.millis);
    }

    #[test]
    fn only_a_future_deadline_has_a_remaining_duration() {
        let end = Deadline::parse("2026-12-20T12:00:00Z").unwrap();
        assert_eq!(end.remaining(end.millis - 1).as_deref(), Some("1 s"));
        assert_eq!(end.remaining(end.millis - 90_061_000).as_deref(), Some("1 j 1 h 1 min 1 s"));
        assert_eq!(end.remaining(end.millis), None);
        assert_eq!(end.remaining(end.millis + 1), None);
    }

    #[test]
    fn countdown_closes_at_the_deadline_and_does_not_run_on_a_rewound_clock() {
        let end = Deadline::parse("2026-12-20T12:00:00Z").unwrap();
        let mut clock = CountdownClock::new(end, end.millis - 1_500).unwrap();
        assert_eq!(end.seconds_left(clock.seen_at), Some(2));
        assert_eq!(clock.sleep_for(clock.seen_at), Some(1000));
        assert!(clock.observe(end.millis - 500, false).is_some());
        assert_eq!(end.seconds_left(clock.seen_at), Some(1));
        assert_eq!(clock.sleep_for(clock.seen_at), Some(500));
        assert!(clock.observe(end.millis - 501, false).is_none());
        assert!(clock.observe(end.millis, false).is_none());
        assert!(CountdownClock::new(end, end.millis).is_none());
    }

    #[test]
    fn proof_cadence_uses_the_most_recent_success_and_the_dialog_window_is_bounded() {
        let end = Deadline::parse("2026-12-20T12:00:00Z").unwrap();
        let start = end.millis - COUNTDOWN_WINDOW_MS * 2;
        let mut clock = CountdownClock::new(end, start).unwrap();
        assert!(clock.observe(start + VERIFY_INTERVAL_MS - 1, false).is_some());
        assert!(!clock.needs_proof());
        assert!(clock.observe(start + VERIFY_INTERVAL_MS, false).is_some());
        assert!(clock.needs_proof());
        assert!(clock.observe(start + VERIFY_INTERVAL_MS + 100, true).is_some());
        assert!(!clock.needs_proof());
        assert!(clock.observe(start + VERIFY_INTERVAL_MS * 2, false).is_some());
        assert!(!clock.needs_proof());
        assert!(clock.observe(start + COUNTDOWN_WINDOW_MS, false).is_none());
    }

    #[test]
    fn only_the_same_member_or_an_unidentifiable_update_withdraws_a_deadline() {
        let end = Deadline::parse("2026-12-20T12:00:00Z").unwrap();
        let same = Deadline::parse("2026-12-20T13:00:00+01:00").unwrap();
        let changed = Deadline::parse("2026-12-20T12:30:00Z").unwrap();
        assert!(!end.revoked_for(4, Some(4), Some(same)));
        assert!(!end.revoked_for(4, Some(9), None));
        assert!(end.revoked_for(4, Some(4), Some(changed)));
        assert!(end.revoked_for(4, Some(4), None));
        assert!(end.revoked_for(4, None, Some(same)));
    }
}
