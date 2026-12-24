/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::custom_emoji;
use unicode_properties::emoji::{EmojiStatus, UnicodeEmoji, is_regional_indicator};
use unicode_segmentation::UnicodeSegmentation;

const DEFAULTS: &str = "😀 😄 😂 🤣 😊 😍 🥰 😎 🤔 🙃 😅 😭 😮 😴 🫡 👍 👎 🙏 👏 🫶 ❤️ 💜 🔥 🎉 ✨ ✅ 👀 🚀 🐈 🍕";
const LIMIT: usize = 36;
pub(crate) const STRIDE: u32 = 1 + LIMIT as u32;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Target {
    account: u64,
    channel: u64,
    guild: Option<u64>,
}

impl Target {
    pub fn checked(owner: Option<u64>, current: Option<u64>, channel: Option<u64>, guild: Option<u64>) -> Option<Self> {
        let account = owner.filter(|&id| id > 0 && current == Some(id))?;
        let channel = channel.filter(|&id| id > 0)?;
        if guild == Some(0) { return None; }
        Some(Self { account, channel, guild })
    }
}

// One grapheme per Unicode button, including joined figures, flags and keycaps.
fn emoji(cluster: &str) -> bool {
    if cluster.len() > 48 { return false; }
    let mut chars = cluster.chars();
    let Some(first) = chars.next() else { return false };
    if first.is_ascii() {
        return matches!(first, '0'..='9' | '#' | '*') && matches!(chars.as_str(), "\u{20e3}" | "\u{fe0f}\u{20e3}");
    }
    if is_regional_indicator(first) {
        return chars.next().is_some_and(is_regional_indicator) && chars.next().is_none();
    }
    cluster.split('\u{200d}').enumerate().all(|(index, part)| {
        let mut chars = part.chars().peekable();
        let Some(base) = chars.next() else { return false };
        if index != 0 && matches!(base, '\u{1f9b0}'..='\u{1f9b3}') { return chars.next().is_none(); }
        if !base.is_emoji_char() || base.is_emoji_component() { return false; }
        chars.next_if_eq(&'\u{fe0f}');
        match chars.next() {
            None => true,
            Some('\u{1f3fb}'..='\u{1f3ff}') => chars.next().is_none() && matches!(
                base.emoji_status(), EmojiStatus::EmojiModifierBase | EmojiStatus::EmojiPresentationAndModifierBase
            ),
            _ => false,
        }
    })
}

pub(crate) fn choices(value: &str) -> Result<Vec<String>, &'static str> {
    let full = "La palette accepte jusqu’à 36 émojis.";
    if value.len() > 4096 { return Err(full); }
    let text = if value.trim().is_empty() { DEFAULTS } else { value };
    let mut palette = Vec::new();
    let mut ids = std::collections::BTreeSet::new();
    for token in text.split_whitespace() {
        if let Some((_, id)) = custom_emoji::parse(token) {
            if !ids.insert(id) { continue; }
            if palette.len() == LIMIT { return Err(full); }
            palette.push(token.to_owned());
            continue;
        }
        for cluster in token.graphemes(true) {
            if !emoji(cluster) { return Err("Utilise un émoji Unicode ou le code Discord <:nom:id>, séparés par des espaces."); }
            if palette.iter().any(|entry| entry == cluster) { continue; }
            if palette.len() == LIMIT { return Err(full); }
            palette.push(cluster.to_owned());
        }
    }
    Ok(palette)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Press {
    Ignore,
    Close,
    Failed,
    Inserted(usize),
}

pub(crate) struct Palette {
    pub root: u32,
    pub items: Vec<String>,
    target: Target,
    selected: u64,
}

impl Palette {
    pub fn new(root: u32, target: Target, preference: &str) -> Result<Self, &'static str> {
        Ok(Self { root, items: choices(preference)?, target, selected: 0 })
    }

    pub fn selected(&self, index: usize) -> bool {
        index < self.items.len() && self.selected & (1 << index) != 0
    }

    pub fn label(&self, index: usize) -> String {
        let value = &self.items[index];
        let Some((name, id)) = custom_emoji::parse(value) else { return value.clone() };
        if self.items.iter().any(|entry| custom_emoji::parse(entry).is_some_and(|(other, key)| other == name && key != id)) {
            format!(":{name}: · {id}")
        } else {
            format!(":{name}:")
        }
    }

    pub fn press(
        &mut self, tag: u32, pressed: Option<Target>, current: Option<Target>,
        insert: impl FnOnce(&str) -> bool,
    ) -> Press {
        let Some(offset) = tag.checked_sub(self.root).and_then(|offset| offset.checked_sub(1)) else { return Press::Ignore };
        let index = offset as usize;
        let Some(item) = self.items.get(index) else { return Press::Ignore };
        if pressed != Some(self.target) || current != Some(self.target) { return Press::Close; }
        if !insert(item) { return Press::Failed; }
        self.selected |= 1 << index;
        Press::Inserted(index)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HERE: Target = Target { account: 1, channel: 2, guild: Some(3) };

    #[test]
    fn defaults_are_valid_and_compound_characters_stay_on_one_button() {
        assert_eq!(choices("").unwrap().len(), 30);
        assert_eq!(choices("   \n"), choices(""));
        assert_eq!(choices("🫶🏽😂 😂\n❤️ 👨‍👩‍👧‍👦 🇫🇷 1️⃣").unwrap(), ["🫶🏽", "😂", "❤️", "👨‍👩‍👧‍👦", "🇫🇷", "1️⃣"]);
    }

    #[test]
    fn cannot_insert_text_mentions_or_partial_sequences_from_settings() {
        for bad in ["😂 @everyone", "<:custom:111111111111111111>@here", "👍🏻\u{202e}", "1", "*", "🇫", "🏽", "🔥\u{200d}", "🔥🏽"] {
            assert!(choices(bad).is_err(), "{bad}");
        }
        let many: String = (0x1f600..0x1f600 + LIMIT as u32).filter_map(char::from_u32).collect();
        assert_eq!(choices(&many).unwrap().len(), LIMIT);
        assert!(choices(&(many + "🍎")).is_err());
        assert!(choices(&"👍".repeat(1025)).is_err());
    }

    #[test]
    fn server_emoji_can_be_repeated_but_not_duplicated_under_an_alias() {
        let mut p = Palette::new(STRIDE, HERE, "👍 <a:cat:123456789012345678> <:old:123456789012345678>").unwrap();
        assert_eq!(p.items.len(), 2);
        assert_eq!(p.label(0), "👍");
        assert_eq!(p.label(1), ":cat:");
        let mut draft = String::new();
        for _ in 0..2 {
            assert_eq!(p.press(STRIDE + 2, Some(HERE), Some(HERE), |code| {
                draft.push_str(code);
                true
            }), Press::Inserted(1));
        }
        assert!(p.selected(1));
        assert_eq!(draft, "<a:cat:123456789012345678>".repeat(2));
        let names = Palette::new(STRIDE, HERE, "<:cat:123456789012345678> <:cat:123456789012345679>").unwrap();
        assert_ne!(names.label(0), names.label(1));
    }

    #[test]
    fn each_click_inserts_once_even_on_the_same_button_and_highlights_successes() {
        let mut palette = Palette::new(STRIDE, HERE, "👍 🚀 🎉").unwrap();
        let mut draft = String::new();
        for index in [1, 0, 1] {
            let press = palette.press(STRIDE + 1 + index, Some(HERE), Some(HERE), |emoji| {
                draft.push_str(emoji);
                true
            });
            assert_eq!(press, Press::Inserted(index as usize));
        }
        assert_eq!(draft, "🚀👍🚀");
        assert!(palette.selected(0) && palette.selected(1));
        assert_eq!(palette.press(STRIDE + 3, Some(HERE), Some(HERE), |_| false), Press::Failed);
        assert!(!palette.selected(2));
    }

    #[test]
    fn refuse_callbacks_from_another_account_channel_guild_or_old_palette() {
        let mut palette = Palette::new(STRIDE * 2, HERE, "🔥").unwrap();
        for target in [None, Some(Target { account: 9, ..HERE }), Some(Target { channel: 9, ..HERE }), Some(Target { guild: None, ..HERE })] {
            assert_eq!(palette.press(STRIDE * 2 + 1, target, Some(HERE), |_| unreachable!()), Press::Close);
            assert_eq!(palette.press(STRIDE * 2 + 1, Some(HERE), target, |_| unreachable!()), Press::Close);
        }
        for tag in [0, STRIDE + 1, STRIDE * 2, STRIDE * 2 + 2, STRIDE * 3, u32::MAX] {
            assert_eq!(palette.press(tag, Some(HERE), Some(HERE), |_| unreachable!()), Press::Ignore);
        }
        assert!(!palette.selected(0));
    }

    #[test]
    fn requires_a_verified_account_and_channel_but_allows_direct_messages() {
        assert_eq!(Target::checked(Some(1), Some(1), Some(2), Some(3)), Some(HERE));
        assert_eq!(Target::checked(Some(1), Some(1), Some(2), None), Some(Target { guild: None, ..HERE }));
        for foreground in [None, Some(0), Some(9)] {
            assert_eq!(Target::checked(foreground, Some(1), Some(2), None), None);
        }
        assert_eq!(Target::checked(Some(1), Some(1), None, None), None);
        assert_eq!(Target::checked(Some(1), Some(1), Some(2), Some(0)), None);
    }
}
