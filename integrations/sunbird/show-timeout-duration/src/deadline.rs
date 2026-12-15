/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::discord_timestamp::parse_timestamp;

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

    pub(crate) fn remaining(self, now: u64) -> Option<String> {
        let millis = self.millis.checked_sub(now).filter(|&value| value != 0)?;
        let seconds = millis.div_ceil(1000);
        Some([
            (seconds / 86_400, "j"),
            (seconds / 3600 % 24, "h"),
            (seconds / 60 % 60, "min"),
            (seconds % 60, "s"),
        ].into_iter().filter(|(value, _)| *value != 0)
            .map(|(value, unit)| format!("{value} {unit}"))
            .collect::<Vec<_>>().join(" "))
    }
}

#[cfg(test)]
mod tests {
    use super::Deadline;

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
}
