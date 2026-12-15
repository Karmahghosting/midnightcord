/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeMap;

pub(crate) const MAX_COLORS: usize = 128;
const MAX_STORAGE_BYTES: usize = 4096;
const FORMAT: &str = "v1\n";

pub(crate) fn snowflake(text: &str) -> Option<u64> {
    if text.len() < 17 || text.len() > 20 || text.starts_with('0') || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

pub(crate) fn color(text: &str) -> Option<u32> {
    let digits = text.strip_prefix('#').unwrap_or(text);
    if digits.len() != 6 || !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) { return None; }
    u32::from_str_radix(digits, 16).ok()
}

#[derive(Default, Debug, Eq, PartialEq)]
pub(crate) struct Palette(BTreeMap<u64, u32>);

impl Palette {
    pub(crate) fn read(raw: Option<&str>) -> Option<Self> {
        let Some(raw) = raw else { return Some(Self::default()); };
        if raw.len() > MAX_STORAGE_BYTES { return None; }
        let mut palette = Self::default();
        for row in raw.strip_prefix(FORMAT)?.split_terminator('\n') {
            let (author, paint) = row.split_once(':')?;
            let author = snowflake(author)?;
            let paint = color(paint)?;
            if palette.get(author).is_some() || !palette.set(author, Some(paint)) { return None; }
        }
        Some(palette)
    }

    pub(crate) fn get(&self, author: u64) -> Option<u32> { self.0.get(&author).copied() }

    pub(crate) fn is_empty(&self) -> bool { self.0.is_empty() }

    pub(crate) fn entries(&self) -> impl Iterator<Item = (u64, u32)> + '_ {
        self.0.iter().map(|(&author, &paint)| (author, paint))
    }

    pub(crate) fn set(&mut self, author: u64, paint: Option<u32>) -> bool {
        if let Some(paint) = paint {
            if paint > 0xffffff || (self.0.len() >= MAX_COLORS && !self.0.contains_key(&author)) { return false; }
            self.0.insert(author, paint);
        } else {
            self.0.remove(&author);
        }
        true
    }

    pub(crate) fn encode(&self) -> String {
        let mut raw = FORMAT.to_owned();
        for (author, paint) in self.entries() {
            raw.push_str(&format!("{author}:{paint:06X}\n"));
        }
        raw
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_COLORS, Palette, color, snowflake};

    #[test]
    fn exact_snowflakes_and_six_hex_digits_only() {
        assert_eq!(color("#aAbBcC"), Some(0xaabbcc));
        assert_eq!(color("000000"), Some(0));
        for value in ["123", "#12345678", "+12345", "#abcdef\n", "🌙bcd"] { assert_eq!(color(value), None); }
        assert_eq!(snowflake("18446744073709551615"), Some(u64::MAX));
        for value in ["01", "18446744073709551616", "012345678901234567", "12345678901234567\n"] {
            assert_eq!(snowflake(value), None);
        }
    }

    #[test]
    fn rejects_corruption_and_keeps_replacements_and_removals_at_capacity() {
        let author = 123456789012345678;
        let mut palette = Palette::read(None).unwrap();
        assert!(palette.is_empty());
        for index in 0..MAX_COLORS { assert!(palette.set(author + index as u64, Some(0))); }
        assert!(!palette.set(author + MAX_COLORS as u64, Some(0)));
        assert!(palette.set(author, Some(0xabcdef)));
        assert_eq!(Palette::read(Some(&palette.encode())), Some(palette));
        let mut palette = Palette::read(Some("v1\n123456789012345678:ABCDEF\n")).unwrap();
        assert!(palette.set(author, None));
        assert!(palette.is_empty());
        assert_eq!(palette.encode(), "v1\n");
        assert_eq!(Palette::read(Some("v1\n123456789012345678:ABCDEF\n123456789012345678:000000\n")), None);
        assert_eq!(Palette::read(Some("v2\n")), None);
    }
}
