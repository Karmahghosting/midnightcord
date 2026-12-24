/*
 * Midnightcord port of the alias feature of FavEmojiFirst.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::collections::{BTreeMap, BTreeSet};
use unicode_properties::emoji::{EmojiStatus, UnicodeEmoji, is_regional_indicator};
use unicode_segmentation::UnicodeSegmentation;

const STORAGE_LIMIT: usize = 8 * 1024;
const MAX_ALIASES: usize = 32;
const MAX_EMOJI_BYTES: usize = 48;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Aliases(BTreeMap<String, String>);

pub fn account_key(account: u64) -> String {
    format!("unicode-aliases:v1:{account}")
}

fn alias_name(input: &str) -> Option<String> {
    if input.len() > 128 {
        return None;
    }
    let name = input.trim().trim_matches(':').to_lowercase();
    if (2..=32).contains(&name.len())
        && name.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'
        })
    {
        return Some(name);
    }
    None
}

fn emoji_element(part: &str, follows_joiner: bool) -> bool {
    let mut chars = part.chars().peekable();
    let Some(base) = chars.next() else {
        return false;
    };
    if follows_joiner && matches!(base, '\u{1f9b0}'..='\u{1f9b3}') {
        return chars.next().is_none();
    }
    if !base.is_emoji_char() || base.is_emoji_component() {
        return false;
    }
    chars.next_if_eq(&'\u{fe0f}');
    match chars.next() {
        None => true,
        Some('\u{1f3fb}'..='\u{1f3ff}') => {
            matches!(
                base.emoji_status(),
                EmojiStatus::EmojiModifierBase | EmojiStatus::EmojiPresentationAndModifierBase
            ) && chars.next().is_none()
        }
        _ => false,
    }
}

fn unicode_emoji(value: &str) -> bool {
    if value.is_empty() || value.len() > MAX_EMOJI_BYTES || value.graphemes(true).count() != 1 {
        return false;
    }
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if first.is_ascii() {
        return (first.is_ascii_digit() || matches!(first, '#' | '*'))
            && matches!(chars.as_str(), "\u{20e3}" | "\u{fe0f}\u{20e3}");
    }
    if is_regional_indicator(first) {
        return chars.next().is_some_and(is_regional_indicator) && chars.next().is_none();
    }
    if first == '🏴' && chars.as_str().ends_with('\u{e007f}') {
        // The three Unicode subdivision flags, encoded as tag sequences.
        return matches!(
            chars.as_str(),
            "\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"
                | "\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}"
                | "\u{e0067}\u{e0062}\u{e0077}\u{e006c}\u{e0073}\u{e007f}"
        );
    }
    value.split('\u{200d}').enumerate().all(|(index, part)| emoji_element(part, index > 0))
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Emoji<'a> {
    Unicode(&'a str),
    Custom(u64),
}

fn identity(value: &str) -> Option<Emoji<'_>> {
    if let Some((_, id)) = crate::custom_emoji::parse(value) {
        return Some(Emoji::Custom(id));
    }
    unicode_emoji(value).then_some(Emoji::Unicode(value))
}

impl Aliases {
    pub fn from_storage(stored: Option<&str>) -> Result<Self, &'static str> {
        let Some(stored) = stored else {
            return Ok(Self::default());
        };
        let invalid = "Impossible de lire les alias enregistrés.";
        if stored.len() > STORAGE_LIMIT {
            return Err(invalid);
        }
        let body = stored.strip_prefix('"').and_then(|value| value.strip_suffix('"')).ok_or(invalid)?;
        let mut rows = body.split(';');
        if rows.next() != Some("1") {
            return Err(invalid);
        }
        let mut aliases = BTreeMap::new();
        let mut emojis = BTreeSet::new();
        for row in rows {
            let (name, emoji) = row.split_once(':').ok_or(invalid)?;
            if aliases.len() >= MAX_ALIASES
                || alias_name(name).as_deref() != Some(name)
                || !emojis.insert(identity(emoji).ok_or(invalid)?)
                || aliases.insert(name.to_owned(), emoji.to_owned()).is_some()
            {
                return Err(invalid);
            }
        }
        Ok(Self(aliases))
    }

    pub fn to_storage(&self) -> String {
        // A custom emoji can contain colons. The first separates the alias
        // from the emoji. Neither field can contain a semicolon or quote.
        let mut record = String::from("\"1");
        for (name, emoji) in self.rows() {
            record.push(';');
            record.push_str(name);
            record.push(':');
            record.push_str(emoji);
        }
        record.push('"');
        record
    }

    pub fn rows(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0.iter().map(|(name, emoji)| (name.as_str(), emoji.as_str()))
    }

    pub fn insert(&mut self, input: &str, emoji: &str) -> Result<(), &'static str> {
        let name = alias_name(input).ok_or("Utilise un alias de 2 à 32 lettres, chiffres ou underscores.")?;
        let emoji = emoji.trim();
        let key = identity(emoji).ok_or("Choisis un seul émoji Unicode ou un code Discord <:nom:id>.")?;
        if let Some(existing) = self.0.get(&name) {
            if identity(existing) != Some(key) { return Err("Cet alias est déjà utilisé."); }
        }
        let previous_name = self.0.iter().find(|(_, value)| identity(value) == Some(key)).map(|(name, _)| name.clone());
        if let Some(previous) = previous_name {
            self.0.remove(&previous);
        } else if self.0.len() >= MAX_ALIASES {
            return Err("Ce compte a atteint la limite de 32 alias.");
        }
        self.0.insert(name, emoji.to_owned());
        Ok(())
    }

    pub fn remove_if_unchanged(&mut self, name: &str, expected: &str) -> Result<(), &'static str> {
        if self.0.get(name).map(String::as_str) != Some(expected) {
            return Err("Cet alias a changé. Rouvre la liste pour le retirer.");
        }
        self.remove(name)
    }

    pub fn clear_if_unchanged(&mut self, expected: &[(String, String)]) -> Result<(), &'static str> {
        if !self.0.iter().eq(expected.iter().map(|(name, value)| (name, value))) {
            return Err("Les alias ont changé. Rouvre la liste pour les retirer.");
        }
        self.0.clear();
        Ok(())
    }

    pub fn remove(&mut self, input: &str) -> Result<(), &'static str> {
        let name = alias_name(input).ok_or("Utilise un alias de 2 à 32 lettres, chiffres ou underscores.")?;
        self.0.remove(&name).map(|_| ()).ok_or("Cet alias est introuvable.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_aliases_roundtrip_without_collisions_and_follow_the_emoji_id() {
        let mut book = Aliases::from_storage(Some(r#""1;cat:🐈""#)).unwrap();
        let original = "<a:cat:123456789012345678>";
        let renamed = "<a:kitty:123456789012345678>";
        book.insert("kitty", original).unwrap();
        assert_eq!(Aliases::from_storage(Some(&book.to_storage())).unwrap(), book);
        assert!(book.insert("cat", original).is_err());
        assert!(book.insert("kitty", "<a:kitty:123456789012345679>").is_err());
        book.insert("kitty", renamed).unwrap();
        assert!(book.remove_if_unchanged("kitty", original).is_err());
        book.insert("kitten", renamed).unwrap();
        assert_eq!(book.rows().collect::<Vec<_>>(), [("cat", "🐈"), ("kitten", renamed)]);
        assert!(Aliases::from_storage(Some(&format!(r#""1;one:{original};two:{renamed}""#))).is_err());
    }

    #[test]
    fn clearing_aliases_requires_the_exact_list_seen_at_confirmation() {
        let mut book = Aliases::default();
        book.insert("one", "🙂").unwrap();
        let before = vec![("one".to_owned(), "🙂".to_owned())];
        book.insert("two", "<:hello:123456789012345678>").unwrap();
        assert!(book.clear_if_unchanged(&before).is_err());
        assert_eq!(book.rows().count(), 2);
        book.remove("two").unwrap();
        book.clear_if_unchanged(&before).unwrap();
        assert_eq!(book.to_storage(), r#""1""#);
    }

    #[test]
    fn validates_a_single_unicode_emoji() {
        for emoji in ["🙂", "❤️", "👍🏽", "🇫🇷", "1️⃣", "#⃣", "👩🏽‍💻", "👩‍🦰", "👨‍👩‍👧‍👦"] {
            assert!(unicode_emoji(emoji), "rejected {emoji:?}");
        }
        for invalid in ["", "http://example.test", "<:custom:12345>", "a", "1", "#", "🙂🙂", "🙂 a", "🇫", "🏽", "🍎🏽", "☺︎", "🙂‍", "🙂́"] {
            assert!(!unicode_emoji(invalid), "accepted {invalid:?}");
        }
    }

    #[test]
    fn normalizes_names_and_keeps_distinct_aliases_in_sorted_order() {
        let mut book = Aliases::default();
        assert!(book.insert("  ::ZED::  ", "🙂").is_ok());
        assert!(book.insert("Alpha_3", "❤️").is_ok());
        assert_eq!(book.rows().collect::<Vec<_>>(), [("alpha_3", "❤️"), ("zed", "🙂")]);
        assert!(book.insert("ZED", "👍").is_err());
        assert!(book.insert("rename", "🙂").is_ok());
        assert!(book.remove("ZED").is_err());
        assert!(book.remove(" :RENAME: ").is_ok());
        assert!(book.insert("a", "🙂").is_err());
        assert!(book.insert("non-ascii-é", "🙂").is_err());
        assert!(book.insert(&"a".repeat(33), "🙂").is_err());
    }

    #[test]
    fn checks_account_scope_and_rejects_malformed_or_ambiguous_stored_records() {
        let mut book = Aliases::default();
        book.insert("test", "🙂").unwrap();
        assert_eq!(Aliases::from_storage(Some(&book.to_storage())).unwrap(), book);
        assert_ne!(account_key(1), account_key(2));
        assert_eq!(Aliases::from_storage(None).unwrap(), Aliases::default());
        for malformed in [
            "{",
            r#""2""#,
            r#""1;unexpected""#,
            r#""1;test:🙂;test:👍""#,
            r#""1;test:🙂;test2:🙂""#,
            r#""1;TEST:🙂""#,
            r#""1;test:<:custom:12345>""#,
            r#""1;test:\u1234""#,
        ] {
            assert!(Aliases::from_storage(Some(malformed)).is_err(), "{malformed}");
        }
        assert!(Aliases::from_storage(Some(&" ".repeat(STORAGE_LIMIT + 1))).is_err());
    }

    #[test]
    fn bounds_aliases_without_discarding_an_existing_name_on_rename() {
        let mut book = Aliases::default();
        for index in 0..MAX_ALIASES {
            let first = char::from_u32(0x1f1e6 + (index / 26) as u32).unwrap();
            let second = char::from_u32(0x1f1e6 + (index % 26) as u32).unwrap();
            book.insert(&format!("flag{index}"), &format!("{first}{second}")).unwrap();
        }
        assert!(book.insert("extra", "😎").is_err());
        assert!(book.insert("first", "🇦🇦").is_ok());
        assert_eq!(book.rows().count(), MAX_ALIASES);
        assert!(book.remove("flag0").is_err());
    }

    #[test]
    fn checks_the_selected_alias_and_emoji_before_removal() {
        let mut book = Aliases::default();
        book.insert("test", "🙂").unwrap();
        assert!(book.remove_if_unchanged("test", "😎").is_err());
        assert_eq!(book.rows().collect::<Vec<_>>(), [("test", "🙂")]);
        book.remove_if_unchanged("test", "🙂").unwrap();
        book.insert("test", "😎").unwrap();
        assert!(book.remove_if_unchanged("test", "🙂").is_err());
        assert_eq!(book.rows().collect::<Vec<_>>(), [("test", "😎")]);
    }
}
