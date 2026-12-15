/* Midnightcord port of Vencord ReplyTimestamp by Kyuuhachi. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::discord_timestamp::parse_timestamp as parse_discord_timestamp;

const DAY: i64 = 86_400;

pub(crate) fn parse_timestamp(text: &str) -> Option<u64> {
    parse_discord_timestamp(text).map(|(millis, _)| millis)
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
