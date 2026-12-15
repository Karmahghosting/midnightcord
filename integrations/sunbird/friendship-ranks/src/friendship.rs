/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::discord_timestamp::parse_timestamp;

const DAY: u64 = 86_400_000;
const MONTHS: [&str; 12] = [
    "janvier", "février", "mars", "avril", "mai", "juin",
    "juillet", "août", "septembre", "octobre", "novembre", "décembre",
];

// Classic floors the elapsed days before applying its fractional thresholds.
const RANKS: [(u64, &str, &str); 7] = [
    (1827, "Besties", "Cinq ans d’amitié."),
    (730, "Royal", "Deux ans d’amitié."),
    (365, "Star", "Un an d’amitié."),
    (183, "Fighter", "Six mois d’amitié."),
    (90, "Burning", "Trois mois d’amitié."),
    (30, "Blooming", "Un mois d’amitié."),
    (0, "Sprout", "Votre amitié débute."),
];

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Friendship {
    pub(crate) date: String,
    pub(crate) rank: &'static str,
    pub(crate) description: &'static str,
}

pub(crate) fn describe(value: &str, now: u64) -> Option<Friendship> {
    if value.len() > 32 { return None; }
    let (millis, (year, month, day)) = parse_timestamp(value)?;
    let days = now.checked_sub(millis)? / DAY;
    let &(_, rank, description) = RANKS.iter().find(|&&(minimum, _, _)| days >= minimum)?;
    let month = MONTHS[month];
    Some(Friendship { date: format!("Amis depuis le {day} {month} {year}."), rank, description })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_classic_rank_thresholds_and_the_original_calendar_date() {
        let since = "2020-02-29T23:59:59-05:00";
        let start = parse_timestamp(since).unwrap().0;
        for (day, expected) in [
            (0, "Sprout"), (29, "Sprout"), (30, "Blooming"), (89, "Blooming"),
            (90, "Burning"), (182, "Burning"), (183, "Fighter"), (364, "Fighter"),
            (365, "Star"), (729, "Star"), (730, "Royal"), (1826, "Royal"), (1827, "Besties"),
        ] {
            let actual = describe(since, start + day * DAY + DAY - 1).unwrap();
            assert_eq!(actual.rank, expected);
            assert_eq!(actual.date, "Amis depuis le 29 février 2020.");
        }
    }

    #[test]
    fn rejects_future_dates_and_malformed_cache_values() {
        let now = parse_timestamp("2026-12-15T12:00:00Z").unwrap().0;
        for value in ["2026-12-15T12:00:00.001Z", "2020-02-30T12:00:00Z", "2020-02-29", "123", ""] {
            assert_eq!(describe(value, now), None, "{value}");
        }
    }
}
