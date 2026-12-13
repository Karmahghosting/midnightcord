/* Midnightcord port of Vencord ReplyTimestamp by Kyuuhachi. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

const DISCORD_EPOCH: u64 = 1_420_070_400_000;
const DAY: i64 = 86_400;
const MONTH_STARTS: [i64; 12] = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
const MONTH_LENGTHS: [i64; 12] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

fn digits(bytes: &[u8]) -> Option<i64> {
    bytes.iter().try_fold(0, |value, &byte| {
        byte.is_ascii_digit().then(|| 10 * value + i64::from(byte - b'0'))
    })
}

fn offset_seconds(bytes: &[u8]) -> Option<i64> {
    match bytes {
        b"Z" => Some(0),
        [sign @ (b'+' | b'-'), hour @ .., b':', minute_a, minute_b] if hour.len() == 2 => {
            let hours = digits(hour)?;
            let minutes = digits(&[*minute_a, *minute_b])?;
            let sign = if *sign == b'+' { 1 } else { -1 };
            (hours < 24 && minutes < 60).then_some(sign * (3600 * hours + 60 * minutes))
        }
        _ => None,
    }
}

pub(crate) fn parse_timestamp(text: &str) -> Option<u64> {
    let (clock, suffix) = text.as_bytes().split_at_checked(19)?;
    if clock[4] != b'-' || clock[7] != b'-' || clock[10] != b'T' || clock[13] != b':' || clock[16] != b':' {
        return None;
    }
    let year = digits(&clock[..4])?;
    if year < 2014 { return None; }
    let month = usize::try_from(digits(&clock[5..7])?.checked_sub(1)?).ok()?;
    let day = digits(&clock[8..10])?;
    let hour = digits(&clock[11..13])?;
    let minute = digits(&clock[14..16])?;
    let second = digits(&clock[17..])?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let leap_day = i64::from(leap && month == 1);
    if day == 0 || day > MONTH_LENGTHS.get(month)? + leap_day || hour >= 24 || minute >= 60 || second >= 60 {
        return None;
    }
    let (millis, zone) = if let Some(fraction_and_zone) = suffix.strip_prefix(b".") {
        let fraction_len = fraction_and_zone.iter().take_while(|byte| byte.is_ascii_digit()).count();
        if !(1..=9).contains(&fraction_len) { return None; }
        let kept = fraction_len.min(3);
        (digits(&fraction_and_zone[..kept])? * 10_i64.pow(3 - kept as u32), &fraction_and_zone[fraction_len..])
    } else {
        (0, suffix)
    };
    let elapsed_year = year - 1;
    let past_leap_days = elapsed_year / 4 - elapsed_year / 100 + elapsed_year / 400;
    let days = (year - 1970) * 365 + (past_leap_days - 477)
        + MONTH_STARTS[month] + i64::from(leap && month > 1) + day - 1;
    let seconds = days * DAY + hour * 3600 + minute * 60 + second - offset_seconds(zone)?;
    let timestamp = u64::try_from(seconds * 1000 + millis).ok()?;
    (timestamp >= DISCORD_EPOCH).then_some(timestamp)
}

pub(crate) fn format_reply(original: u64, reply: u64, original_offset: Option<i32>, reply_offset: Option<i32>) -> Option<String> {
    if original > reply { return None; }
    let original_seconds = i64::try_from(original / 1000).ok()?;
    let reply_seconds = i64::try_from(reply / 1000).ok()?;
    let local_day = |seconds: i64, offset: i32| (seconds + i64::from(offset)).div_euclid(DAY);
    let same_day = original_offset.zip(reply_offset).is_some_and(|(first, second)| {
        local_day(original_seconds, first) == local_day(reply_seconds, second)
    });
    let style = if same_day { 't' } else { 'f' };
    Some(format!("Message cité · <t:{original_seconds}:{style}>"))
}

#[cfg(test)]
mod tests {
    use super::{format_reply, parse_timestamp};

    #[test]
    fn parses_the_actual_timestamp_and_validates_the_calendar() {
        assert_eq!(parse_timestamp("2026-12-13T04:05:06.129987654+01:00"), Some(1_797_131_106_129));
        assert_eq!(parse_timestamp("2014-12-31T23:00:00-01:00"), Some(1_420_070_400_000));
        assert_eq!(parse_timestamp("2024-02-29T00:00:00.1Z"), Some(1_709_164_800_100));
        for value in [
            "2026-02-29T04:05:06Z", "2024-02-30T00:00:00Z", "2024-00-01T00:00:00Z",
            "2026-12-13T04:05:06.1234567890Z", "2026-12-13T04:05:06.Z", "2026-12-13T04:05:06",
            "2026-12-13T04:05:06+24:00", "2026-12-13T24:05:06Z", "2014-12-31T23:59:59Z",
        ] {
            assert_eq!(parse_timestamp(value), None, "{value}");
        }
    }

    #[test]
    fn chooses_clock_or_date_using_each_instants_local_day() {
        let original = parse_timestamp("2026-03-29T01:00:00Z").unwrap();
        let reply = parse_timestamp("2026-03-29T22:15:00Z").unwrap();
        assert_eq!(format_reply(original, reply, Some(3600), Some(3600)),
            Some(format!("Message cité · <t:{}:t>", original / 1000)));
        assert_eq!(format_reply(original, reply, Some(3600), Some(7200)),
            Some(format!("Message cité · <t:{}:f>", original / 1000)));
        assert_eq!(format_reply(original, reply, None, Some(3600)),
            Some(format!("Message cité · <t:{}:f>", original / 1000)));
        assert_eq!(format_reply(reply, original, Some(0), Some(0)), None);
    }
}
