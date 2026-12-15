/* SPDX-License-Identifier: GPL-3.0-or-later */

use unicode_normalization::UnicodeNormalization;

use crate::discord_timestamp::parse_timestamp;
use crate::journal::{Entry, Kind};
use crate::media::MediaMask;

pub(crate) const MAX_QUERY_BYTES: usize = 120;
const DAY_MS: i64 = 86_400_000;
const MIN_SNOWFLAKE: u64 = 10_000_000_000_000_000;

#[derive(Clone, Copy)]
enum Predicate {
    Author(u64),
    Message(u64),
    Channel(u64),
    Guild(u64),
    Media(u8),
    Link,
    After(i64),
    Before(i64),
    Around(i64),
}

impl Predicate {
    fn matches(self, entry: &Entry, scope: Option<(u64, Option<u64>)>) -> Option<bool> {
        let at = i64::try_from(entry.at).unwrap_or(i64::MAX);
        match self {
            Self::Author(author) => (entry.author >= MIN_SNOWFLAKE).then_some(entry.author == author),
            Self::Message(message) => (entry.message >= MIN_SNOWFLAKE).then_some(entry.message == message),
            Self::Channel(channel) => scope.map(|(current, _)| current == channel),
            Self::Guild(guild) => scope.map(|(_, current)| current == Some(guild)),
            Self::Link => entry.has_link,
            Self::Media(kind) => match entry.media {
                Some(mask) if mask.bits() == 0 => Some(false),
                Some(mask) if mask.contains(kind) => Some(true),
                _ => None,
            },
            Self::After(midnight) => Some(at >= midnight),
            Self::Before(midnight) => Some(at < midnight),
            Self::Around(midnight) => Some(at.abs_diff(midnight) < DAY_MS as u64),
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct Filter {
    text: String,
    predicates: Vec<(Predicate, bool)>,
    kind: Option<Kind>,
    deleted_mentions: bool,
    scope: Option<(u64, Option<u64>)>,
}

impl Filter {
    pub(crate) fn parse(input: &str) -> Option<Self> {
        if input.len() > MAX_QUERY_BYTES || input.chars().any(|ch| ch.is_control() || matches!(ch,
            '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
        )) {
            return None;
        }
        let query = fold_text(input.trim());
        if query.len() > MAX_QUERY_BYTES { return None; }
        let mut words = Vec::new();
        let mut predicates = Vec::new();
        for word in query.split_whitespace() {
            let Some((prefix, value)) = word.split_once(':') else {
                words.push(word);
                continue;
            };
            let field = prefix.trim_start_matches('!');
            let predicate = match field {
                "from" | "user" => Predicate::Author(snowflake(value)?),
                "message" => Predicate::Message(snowflake(value)?),
                "in" | "channel" => Predicate::Channel(snowflake(value)?),
                "guild" | "server" => Predicate::Guild(snowflake(value)?),
                "has" if value == "link" => Predicate::Link,
                "has" => Predicate::Media(match value {
                    "attachment" => MediaMask::ATTACHMENT,
                    "image" => MediaMask::IMAGE,
                    "video" => MediaMask::VIDEO,
                    "embed" => MediaMask::EMBED,
                    _ => return None,
                }),
                "after" => Predicate::After(utc_midnight(value)?),
                "before" => Predicate::Before(utc_midnight(value)?),
                "around" | "near" | "during" => Predicate::Around(utc_midnight(value)?),
                _ => {
                    words.push(word);
                    continue;
                }
            };
            if prefix.len() - field.len() > 1 { return None; }
            predicates.push((predicate, prefix == field));
        }
        let text = if predicates.is_empty() { query } else { words.join(" ") };
        Some(Self { text, predicates, ..Self::default() })
    }

    pub(crate) fn with_kind(mut self, kind: Option<Kind>) -> Self {
        self.kind = kind;
        self
    }

    pub(crate) fn with_deleted_mentions(mut self) -> Self {
        self.kind = Some(Kind::Deleted);
        self.deleted_mentions = true;
        self
    }

    pub(crate) fn in_scope(mut self, channel: u64, guild: Option<u64>) -> Self {
        self.scope = Some((channel, guild));
        self
    }

    pub(crate) fn entries<'a>(&self, rows: &'a [Entry], message: Option<u64>, newest: bool) -> Vec<&'a Entry> {
        let mut matches: Vec<_> = rows.iter().filter(|entry| {
            message.is_none_or(|id| id == entry.message) && self.matches(entry)
        }).collect();
        if !newest { matches.reverse(); }
        matches
    }

    pub(crate) fn matches(&self, entry: &Entry) -> bool {
        if self.kind.is_some_and(|kind| entry.kind != kind)
            || (self.deleted_mentions && entry.ghost_mention.is_none())
            || !self.predicates.iter().all(|(predicate, desired)| predicate.matches(entry, self.scope) == Some(*desired))
        {
            return false;
        }
        let contains = |excerpt: &str| fold_text(excerpt).contains(&self.text);
        self.text.is_empty() || entry.before.as_deref().is_some_and(contains)
            || (entry.kind != Kind::Deleted && entry.after.as_deref().is_some_and(contains))
    }
}

fn fold_text(text: &str) -> String {
    text.nfc().collect::<String>().to_lowercase().nfc().collect()
}

fn snowflake(value: &str) -> Option<u64> {
    if !(17..=20).contains(&value.len()) || value.starts_with('0') || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

fn utc_midnight(date: &str) -> Option<i64> {
    if date.len() != 10 || !date.is_ascii() || !date.as_bytes()[..4].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let year = date[..4].parse::<i64>().ok()?;
    // The shared Discord timestamp parser starts in 2015. Earlier dates have
    // the same Gregorian calendar after an exact number of 400-year cycles.
    let cycles = ((2015 - year).max(0) + 399) / 400;
    let shifted_year = year + cycles * 400;
    let (shifted, _) = parse_timestamp(&format!("{shifted_year:04}{}T00:00:00Z", &date[4..]))?;
    Some(i64::try_from(shifted).ok()? - cycles * 146_097 * DAY_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AUTHOR: u64 = 100_000_000_000_000_001;
    const MESSAGE: u64 = 100_000_000_000_000_002;
    const MIDNIGHT: u64 = 1_797_292_800_000;

    fn entry(kind: Kind) -> Entry {
        Entry {
            message: MESSAGE,
            author: AUTHOR,
            at: MIDNIGHT,
            kind,
            before: Some("Équipe [A+B] a proposé".to_owned()),
            after: Some("Document final".to_owned()),
            has_link: None,
            ghost_mention: None,
            media: None,
        }
    }

    #[test]
    fn deleted_mentions_filter_requires_a_confirmed_deletion_marker() {
        let filter = Filter::parse("équipe").unwrap().with_deleted_mentions();
        let deleted = entry(Kind::Deleted);
        assert!(!filter.matches(&deleted));
        let mention = Entry { ghost_mention: Some(crate::journal::GhostMention::Direct), ..deleted };
        assert!(filter.matches(&mention));
        assert!(!filter.matches(&Entry { kind: Kind::Edited, ..mention }));
    }

    #[test]
    fn media_negation_requires_a_verified_empty_inventory() {
        let image = Filter::parse("has:image").unwrap();
        let no_image = Filter::parse("!has:image").unwrap();
        let row = entry(Kind::Deleted);
        assert!(!image.matches(&row) && !no_image.matches(&row));
        let attach = Entry { media: MediaMask::from_bits(MediaMask::ATTACHMENT), ..row.clone() };
        assert!(!image.matches(&attach) && !no_image.matches(&attach));
        let empty = Entry { media: MediaMask::from_bits(0), ..row.clone() };
        assert!(!image.matches(&empty) && no_image.matches(&empty));
        let photo = Entry { media: MediaMask::from_bits(MediaMask::EMBED | MediaMask::IMAGE), ..row };
        assert!(image.matches(&photo) && !no_image.matches(&photo));
        assert!(Filter::parse("!!has:image").is_none());
    }

    #[test]
    fn link_filters_match_only_a_verified_positive_or_negative_fact() {
        let link = Filter::parse("has:link").unwrap();
        let no_link = Filter::parse("!has:link").unwrap();
        for state in [Some(true), Some(false), None] {
            let row = Entry { has_link: state, before: Some("[lien masqué]".to_owned()), ..entry(Kind::Deleted) };
            assert_eq!(link.matches(&row), state == Some(true));
            assert_eq!(no_link.matches(&row), state == Some(false));
        }
        assert!(Filter::parse("!!has:link").is_none());
    }

    #[test]
    fn channel_and_guild_filters_use_only_the_verified_scope() {
        let row = entry(Kind::Edited);
        let in_room = Filter::parse(&format!("in:{MESSAGE} !server:{AUTHOR}")).unwrap();
        assert!(!in_room.matches(&row));
        assert!(in_room.clone().in_scope(MESSAGE, None).matches(&row));
        assert!(!in_room.clone().in_scope(MESSAGE, Some(AUTHOR)).matches(&row));
        assert!(!in_room.in_scope(AUTHOR, None).matches(&row));
        assert!(Filter::parse("channel:nom").is_none());
    }

    #[test]
    fn filters_literal_normalized_excerpts_without_searching_other_fields() {
        let edited = entry(Kind::Edited);
        for query in ["  e\u{0301}QUIPE [a+b]  ", "DOCUMENT FINAL", "proposé", ""] {
            assert!(Filter::parse(query).unwrap().matches(&edited), "{query}");
        }
        for query in [".*", "document proposé", "12/12/2026", &MESSAGE.to_string()] {
            assert!(!Filter::parse(query).unwrap().matches(&edited), "{query}");
        }
        assert!(!Filter::parse("document").unwrap().matches(&entry(Kind::Deleted)));
        assert!(Filter::parse("document").unwrap().matches(&entry(Kind::Followed)));
        assert!(!Filter::parse("document").unwrap().matches(&Entry { before: None, after: None, ..edited }));
    }

    #[test]
    fn combines_exact_identity_and_kind_with_a_contiguous_text_search() {
        let followed = entry(Kind::Followed);
        let filter = Filter::parse(&format!("DOCUMENT from:{AUTHOR} FINAL message:{MESSAGE}")).unwrap();
        assert!(filter.matches(&followed));
        assert!(!filter.matches(&Entry { message: MESSAGE + 1, ..followed.clone() }));
        assert!(!filter.matches(&Entry { author: AUTHOR + 1, ..followed.clone() }));
        let edits = filter.with_kind(Some(Kind::Edited));
        assert!(edits.matches(&entry(Kind::Edited)));
        assert!(!edits.matches(&followed));
        assert!(!edits.matches(&entry(Kind::Deleted)));
        assert!(Filter::parse(&format!("user:{AUTHOR}")).unwrap().matches(&followed));

        let not_author = Filter::parse(&format!("!from:{}", AUTHOR + 1)).unwrap();
        assert!(not_author.matches(&followed));
        assert!(!not_author.matches(&Entry { author: 0, ..followed }));
    }

    #[test]
    fn full_filter_selection_keeps_scope_kind_single_message_and_order() {
        let channel = 200_000_000_000_000_001;
        let guild = 200_000_000_000_000_002;
        let rows: Vec<_> = (0..32).map(|index| Entry {
            message: MESSAGE + index,
            author: AUTHOR + u64::from(index == 1),
            ..entry(if index == 2 { Kind::Deleted } else { Kind::Edited })
        }).collect();
        let filter = Filter::parse(&format!("document from:{AUTHOR} in:{channel} guild:{guild}")).unwrap()
            .in_scope(channel, Some(guild)).with_kind(Some(Kind::Edited));
        let newest = filter.entries(&rows, None, true);
        let oldest = filter.entries(&rows, None, false);
        assert_eq!(newest.len(), 30);
        assert_eq!(newest.first().unwrap().message, MESSAGE);
        assert_eq!(oldest.first().unwrap().message, MESSAGE + 31);
        assert!(filter.entries(&rows, Some(MESSAGE + 3), true) == [&rows[3]]);
        assert!(filter.entries(&rows, Some(MESSAGE + 1), true).is_empty());
        assert!(filter.in_scope(channel + 1, Some(guild)).entries(&rows, None, true).is_empty());
    }

    #[test]
    fn uses_exact_utc_date_boundaries_and_validates_the_gregorian_calendar() {
        assert_eq!(utc_midnight("2026-12-15"), Some(MIDNIGHT as i64));
        assert_eq!(utc_midnight("2000-02-29"), Some(951_782_400_000));
        assert_eq!(utc_midnight("1970-01-01"), Some(0));
        assert_eq!(utc_midnight("1969-12-31"), Some(-DAY_MS));
        assert_eq!(utc_midnight("0000-02-29"), Some(-62_162_121_600_000));
        assert_eq!(utc_midnight("1900-02-29"), None);

        let base = entry(Kind::Edited);
        let prior = Entry { at: MIDNIGHT - 1, ..base.clone() };
        let after = Filter::parse("after:2026-12-15").unwrap();
        let before = Filter::parse("before:2026-12-15").unwrap();
        assert!(after.matches(&base));
        assert!(!after.matches(&prior));
        assert!(before.matches(&prior));
        assert!(!before.matches(&base));
        for operator in ["around", "near", "during"] {
            let around = Filter::parse(&format!("{operator}:2026-12-15")).unwrap();
            assert!(around.matches(&prior));
            for at in [MIDNIGHT - DAY_MS as u64, MIDNIGHT + DAY_MS as u64] {
                assert!(!around.matches(&Entry { at, ..base.clone() }));
            }
        }
    }

    #[test]
    fn rejects_invalid_filters_and_bounds_the_input_and_normalized_form() {
        for text in ["from:", "user:nom", "message:+12345678901234567", "message:18446744073709551616",
            "!!from:100000000000000001", "before:2025-02-29", "after:12/12/2026", "around:2026-12-15T00:00:00Z",
            "before:2026-2-01", "un\ndeux", "un\u{061c}deux", "un\u{202e}deux", "un\u{2028}deux"]
        {
            assert!(Filter::parse(text).is_none(), "{text}");
        }
        assert!(Filter::parse(&"x".repeat(MAX_QUERY_BYTES)).is_some());
        assert!(Filter::parse(&"x".repeat(MAX_QUERY_BYTES + 1)).is_none());
        assert!(Filter::parse(&"İ".repeat(MAX_QUERY_BYTES / 2)).is_none());
    }
}
