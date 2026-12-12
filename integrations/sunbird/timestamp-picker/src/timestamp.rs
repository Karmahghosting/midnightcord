/*
 * Midnightcord port of the SendTimestamps composer picker.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::fmt;

const DAY: i64 = 86_400;
const MONTH_NAMES: [&str; 12] = [
    "janvier", "février", "mars", "avril", "mai", "juin",
    "juillet", "août", "septembre", "octobre", "novembre", "décembre",
];
const DAY_NAMES: [&str; 7] = ["jeudi", "vendredi", "samedi", "dimanche", "lundi", "mardi", "mercredi"];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CivilTime {
    year: i64,
    month: u8,
    day: u8,
    hour: u8,
    minute: u8,
}

fn leap(year: i64) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

fn month_days(year: i64, month: u8) -> Option<u8> {
    Some(match month {
        2 if leap(year) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return None,
    })
}

fn days_before_year(year: i64) -> i64 {
    let n = year - 1;
    n * 365 + n / 4 - n / 100 + n / 400
}

impl CivilTime {
    pub fn parse(value: &str) -> Option<Self> {
        let [a, b, c, d, b'-', e, f, b'-', g, h, b' ' | b'T', i, j, b':', k, l] =
            *value.as_bytes() else { return None };
        let digits = |first: u8, second: u8| {
            (first.is_ascii_digit() && second.is_ascii_digit())
                .then(|| (first - b'0') * 10 + (second - b'0'))
        };
        let year = i64::from(digits(a, b)?) * 100 + i64::from(digits(c, d)?);
        let month = digits(e, f)?;
        let day = digits(g, h)?;
        let hour = digits(i, j)?;
        let minute = digits(k, l)?;
        if year < 1970 || !(1..=month_days(year, month)?).contains(&day) || hour > 23 || minute > 59 {
            return None;
        }
        Some(Self { year, month, day, hour, minute })
    }

    fn days(self) -> i64 {
        let preceding = (1..self.month).map(|month| i64::from(month_days(self.year, month).unwrap_or(0))).sum::<i64>();
        days_before_year(self.year) - days_before_year(1970) + preceding + i64::from(self.day) - 1
    }

    fn wall_seconds(self) -> i64 {
        self.days() * DAY + i64::from(self.hour) * 3600 + i64::from(self.minute) * 60
    }

    pub fn from_local_epoch(seconds: i64) -> Option<Self> {
        let days = seconds.div_euclid(DAY);
        let absolute = days + days_before_year(1970);
        if days < 0 || absolute >= days_before_year(10000) {
            return None;
        }
        let mut year = 1970 + days / 366;
        while days_before_year(year + 1) <= absolute {
            year += 1;
        }
        let mut day = absolute - days_before_year(year);
        let mut month = 1;
        while day >= i64::from(month_days(year, month)?) {
            day -= i64::from(month_days(year, month)?);
            month += 1;
        }
        let time = seconds.rem_euclid(DAY);
        Some(Self { year, month, day: (day + 1) as u8, hour: (time / 3600) as u8, minute: (time / 60 % 60) as u8 })
    }

    pub fn preview(self, format: Format, unix_seconds: i64, now: i64) -> String {
        let Self { year, month, day, hour, minute } = self;
        let short_time = || format!("{hour:02}:{minute:02}");
        let time_seconds = || format!("{hour:02}:{minute:02}:00");
        let short_date = || format!("{day:02}/{month:02}/{year}");
        let long_date = || format!("{day} {} {year}", MONTH_NAMES[usize::from(month - 1)]);
        let weekday = || DAY_NAMES[self.days().rem_euclid(7) as usize];
        match format.key {
            "" | "f" => format!("{} à {}", long_date(), short_time()),
            "t" => short_time(),
            "T" => time_seconds(),
            "d" => short_date(),
            "D" => long_date(),
            "F" => format!("{} {} à {}", weekday(), long_date(), short_time()),
            "s" => format!("{}, {}", short_date(), short_time()),
            "S" => format!("{}, {}", short_date(), time_seconds()),
            "R" => relative_preview(unix_seconds, now),
            _ => String::new(),
        }
    }
}

impl fmt::Display for CivilTime {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        let Self { year, month, day, hour, minute } = *self;
        write!(out, "{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}")
    }
}

fn relative_preview(target: i64, now: i64) -> String {
    let delta = target - now;
    let absolute = delta.unsigned_abs();
    if absolute < 60 {
        return "à l’instant".to_owned();
    }
    let (amount, unit) = match absolute {
        0..3600 => (absolute / 60, "minute"),
        3600..86400 => (absolute / 3600, "heure"),
        86400..2_592_000 => (absolute / 86400, "jour"),
        2_592_000..31_536_000 => (absolute / 2_592_000, "mois"),
        _ => (absolute / 31_536_000, "an"),
    };
    let direction = if delta < 0 { "il y a" } else { "dans" };
    let plural = if amount != 1 && unit != "mois" { "s" } else { "" };
    format!("{direction} {amount} {unit}{plural}")
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LocalInstant {
    pub seconds: i64,
    pub ambiguous: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TimeError {
    MissingOffset,
    Nonexistent,
}

// A wall clock time can map to two instants when daylight saving time ends, or
// to none when the clock jumps forward. Confirm every possible offset against
// the host at the resulting UTC instant, before choosing the earlier match.
pub fn resolve_local(time: CivilTime, offset_at: impl Fn(u64) -> Option<i32>) -> Result<LocalInstant, TimeError> {
    let local = time.wall_seconds();
    let offset = |seconds: i64| {
        offset_at(u64::try_from(seconds).ok()? * 1000)
            .map(i64::from)
            .filter(|seconds| seconds.abs() <= DAY)
    };
    let mut matched = Vec::new();
    let mut known = false;
    for sample in [local - DAY, local, local + DAY] {
        let Some(guess) = offset(sample) else { continue };
        known = true;
        let candidate = local - guess;
        if !matched.contains(&candidate) && offset(candidate) == Some(guess) {
            matched.push(candidate);
        }
    }
    let Some(seconds) = matched.iter().copied().min() else {
        return Err(if known { TimeError::Nonexistent } else { TimeError::MissingOffset });
    };
    Ok(LocalInstant { seconds, ambiguous: matched.len() > 1 })
}

pub fn current_civil_time(now_ms: u64, offset: i32) -> Option<CivilTime> {
    let seconds = i64::try_from(now_ms / 1000).ok()?;
    CivilTime::from_local_epoch(seconds + i64::from(offset))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Format {
    pub key: &'static str,
    pub label: &'static str,
}

pub const FORMATS: [Format; 10] = [
    Format { key: "", label: "Date longue et heure (par défaut)" },
    Format { key: "t", label: "Heure courte" },
    Format { key: "T", label: "Heure avec secondes" },
    Format { key: "d", label: "Date courte" },
    Format { key: "D", label: "Date longue" },
    Format { key: "f", label: "Date longue et heure" },
    Format { key: "F", label: "Jour, date et heure" },
    Format { key: "s", label: "Date courte et heure" },
    Format { key: "S", label: "Date courte et heure avec secondes" },
    Format { key: "R", label: "Temps relatif" },
];

pub fn format_for(value: &str) -> Option<Format> {
    FORMATS.iter().copied().find(|format| format.key == value)
}

pub fn timestamp_markup(instant: LocalInstant, format: Format) -> String {
    let seconds = instant.seconds;
    if format.key.is_empty() { format!("<t:{seconds}>") } else { format!("<t:{seconds}:{}>", format.key) }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Scope {
    pub account: u64,
    pub channel: u64,
    pub guild: Option<u64>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Selection {
    pub civil: CivilTime,
    pub instant: LocalInstant,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Target {
    Composer(Scope),
    Clipboard(u64),
}

impl Target {
    pub fn is_current(self, account: Option<u64>, place: Option<Scope>) -> bool {
        match self {
            Self::Composer(scope) => account == Some(scope.account) && place == Some(scope)
                && scope.account != 0 && scope.channel != 0,
            Self::Clipboard(owner) => account == Some(owner) && owner != 0,
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum Output {
    Insert(String),
    Copy(String),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Picker {
    pub target: Target,
    pub format: Format,
    pub selection: Option<Selection>,
}

impl Picker {
    pub fn output(self, account: Option<u64>, place: Option<Scope>) -> Option<Output> {
        if !self.target.is_current(account, place) {
            return None;
        }
        let markup = timestamp_markup(self.selection?.instant, self.format);
        Some(match self.target {
            Target::Composer(_) => Output::Insert(markup + " "),
            Target::Clipboard(_) => Output::Copy(markup),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_strict_civil_input_and_round_trips_leap_days() {
        for invalid in [
            "2025-02-29 12:00", "2100-02-29 08:00", "1969-12-31 23:59", "2026-02-00 12:00",
            "2026-13-02 12:00", "2026-01-02 24:00", "2026-01-02 12:60", "2026-01-02 12:0é",
            "2026-01-02 12:00:15", "26-1-2 12:00",
        ] {
            assert_eq!(CivilTime::parse(invalid), None, "{invalid}");
        }
        for valid in ["1970-01-01 00:00", "2000-02-29 23:59", "2024-02-29 16:00", "9999-12-31 23:59"] {
            let time = CivilTime::parse(valid).unwrap();
            assert_eq!(CivilTime::from_local_epoch(time.wall_seconds()), Some(time));
            assert_eq!(time.to_string(), valid);
        }
        assert_eq!(CivilTime::parse("2024-02-29T16:00"), CivilTime::parse("2024-02-29 16:00"));
        assert_eq!(current_civil_time(3_600_000, 1800).unwrap().to_string(), "1970-01-01 01:30");
    }

    #[test]
    fn verifies_known_utc_seconds_and_non_integer_hour_offset() {
        let civil = CivilTime::parse("2024-02-29 12:30").unwrap();
        let utc = resolve_local(civil, |_| Some(0)).unwrap();
        assert_eq!(utc, LocalInstant { seconds: 1_709_209_800, ambiguous: false });
        assert_eq!(resolve_local(civil, |_| Some(20_700)).unwrap().seconds, utc.seconds - 20_700);
        assert_eq!(resolve_local(civil, |_| None), Err(TimeError::MissingOffset));
    }

    #[test]
    fn skips_dst_gaps_and_picks_the_early_occurrence_of_an_overlap() {
        let spring = CivilTime::parse("2026-03-29 01:00").unwrap().wall_seconds() as u64 * 1000;
        let autumn = CivilTime::parse("2026-10-25 01:00").unwrap().wall_seconds() as u64 * 1000;
        let offset = |ms| Some(if (spring..autumn).contains(&ms) { 7200 } else { 3600 });
        let missing = CivilTime::parse("2026-03-29 02:30").unwrap();
        assert_eq!(resolve_local(missing, offset), Err(TimeError::Nonexistent));
        let overlap = CivilTime::parse("2026-10-25 02:30").unwrap();
        assert_eq!(
            resolve_local(overlap, offset),
            Ok(LocalInstant { seconds: overlap.wall_seconds() - 7200, ambiguous: true })
        );
        let civil = CivilTime::parse("2026-03-29 03:00").unwrap();
        assert_eq!(resolve_local(civil, offset).unwrap().seconds, civil.wall_seconds() - 7200);
    }

    #[test]
    fn returns_the_classic_markup_for_every_format_and_inserts_only_for_the_open_context() {
        let civil = CivilTime::parse("2024-02-29 12:30").unwrap();
        let instant = resolve_local(civil, |_| Some(0)).unwrap();
        let home = Scope { account: 1, channel: 2, guild: Some(3) };
        let mut picker = Picker {
            target: Target::Composer(home), format: FORMATS[0], selection: Some(Selection { civil, instant })
        };
        assert_eq!(picker.output(Some(home.account), Some(home)), Some(Output::Insert("<t:1709209800> ".to_owned())));
        for key in ["t", "T", "d", "D", "f", "F", "s", "S", "R"] {
            picker.format = format_for(key).unwrap();
            assert_eq!(picker.output(Some(home.account), Some(home)), Some(Output::Insert(format!("<t:1709209800:{key}> "))));
        }
        assert_eq!(format_for("R><@everyone>"), None);
        assert_eq!(picker.output(Some(4), Some(Scope { account: 4, ..home })), None);
        assert_eq!(picker.output(Some(home.account), Some(Scope { channel: 4, ..home })), None);
        assert_eq!(picker.output(Some(home.account), Some(Scope { guild: None, ..home })), None);
        picker.selection = None;
        assert_eq!(picker.output(Some(home.account), Some(home)), None);
    }

    #[test]
    fn settings_can_copy_without_a_composer_and_never_prepare_an_insertion() {
        let civil = CivilTime::parse("2024-02-29 12:30").unwrap();
        let instant = resolve_local(civil, |_| Some(0)).unwrap();
        let mut picker = Picker {
            target: Target::Clipboard(1), format: format_for("R").unwrap(),
            selection: Some(Selection { civil, instant }),
        };

        assert_eq!(picker.output(Some(1), None), Some(Output::Copy("<t:1709209800:R>".to_owned())));
        assert_eq!(picker.output(Some(2), None), None);
        assert_eq!(picker.output(None, None), None);
        picker.selection = None;
        assert_eq!(picker.output(Some(1), None), None);
        assert!(!Target::Clipboard(0).is_current(Some(0), None));
    }

    #[test]
    fn previews_the_selected_format_without_markdown() {
        let civil = CivilTime::parse("2024-02-29 12:30").unwrap();
        let seconds = civil.wall_seconds();
        assert_eq!(civil.preview(format_for("F").unwrap(), seconds, 0), "jeudi 29 février 2024 à 12:30");
        assert_eq!(civil.preview(format_for("S").unwrap(), seconds, 0), "29/02/2024, 12:30:00");
        assert_eq!(civil.preview(format_for("R").unwrap(), seconds, seconds - DAY * 2), "dans 2 jours");
        assert_eq!(civil.preview(format_for("R").unwrap(), seconds, seconds + 60), "il y a 1 minute");
    }
}
