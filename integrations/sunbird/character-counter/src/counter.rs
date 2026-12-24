/* SPDX-License-Identifier: GPL-3.0-or-later */

fn counter_color(used: u64, limit: u64, enabled: bool) -> Option<u32> {
    if !enabled { return None; }
    match used.saturating_mul(100) / limit {
        0..50 => None,
        50..75 => Some(0xE5B138),
        75..90 => Some(0xE88231),
        _ => Some(0xE05258),
    }
}

/// Sunbird's composer-count supplies the actual limit and length, never the draft.
/// Discord owns the negative counter above the limit and reserves 19 bytes for digits.
pub fn native_count(id: u64, colors: bool) -> Option<(String, Option<u32>)> {
    let limit = id >> 32;
    let used = id & u64::from(u32::MAX);
    if used == 0 || used > limit { return None; }
    let label = format!("{used}/{limit}");
    if label.len() > 19 { return None; }
    // A decoration piece uses ARGB, whereas the dialog's text takes RGB.
    let color = counter_color(used, limit, colors).map(|rgb| 0xff00_0000 | rgb);
    Some((label, color))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pub account: u64,
    channel: u64,
    guild: Option<u64>,
}

impl Target {
    pub fn checked(foreground: Option<u64>, current: Option<u64>, channel: Option<u64>, guild: Option<u64>) -> Option<Self> {
        let account = foreground.filter(|&id| id != 0 && current == Some(id))?;
        let channel = channel.filter(|&id| id != 0)?;
        if guild == Some(0) { return None; }
        Some(Self { account, channel, guild })
    }

    pub fn matches(self, channel: Option<u64>, guild: Option<u64>) -> bool {
        channel == Some(self.channel) && guild == self.guild
    }
}

pub struct Draft {
    target: Target,
    limit: usize,
    units: usize,
    text: Option<String>,
}

impl Draft {
    pub fn new(target: Target, premium: Option<i64>) -> Self {
        Self { target, limit: if premium == Some(2) { 4000 } else { 2000 }, units: 0, text: None }
    }

    pub fn edit(&mut self, text: String) {
        // Classic uses JavaScript String.length, including both halves of a surrogate pair.
        self.units = text.encode_utf16().count();
        self.text = (self.units <= self.limit && !text.trim().is_empty() && !text.contains('\0')).then_some(text);
    }

    pub fn label(&self) -> String {
        let count = format!("{} / {}", self.units, self.limit);
        match self.units.cmp(&self.limit) {
            std::cmp::Ordering::Less => {
                let left = self.limit - self.units;
                if left == 1 { format!("{count} · 1 caractère restant") }
                else { format!("{count} · {left} caractères restants") }
            }
            std::cmp::Ordering::Equal => format!("{count} · Limite atteinte"),
            std::cmp::Ordering::Greater => {
                let over = self.units - self.limit;
                if over == 1 { format!("{count} · 1 caractère en trop") }
                else { format!("{count} · {over} caractères en trop") }
            }
        }
    }

    pub fn color(&self, enabled: bool) -> Option<u32> {
        counter_color(self.units as u64, self.limit as u64, enabled)
    }

    pub fn ready(&self) -> bool { self.text.is_some() }

    pub fn insertion(&self, event: Option<Target>, active: Option<Target>) -> Option<&str> {
        if event != Some(self.target) || active != Some(self.target) { return None; }
        self.text.as_deref()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HERE: Target = Target { account: 1, channel: 2, guild: Some(3) };

    #[test]
    fn native_count_uses_both_host_values_for_every_render() {
        for (used, limit) in [(1, 2000), (124, 2000), (124, 4000), (4000, 4000), (23, 80), (1, 80)] {
            let id = (limit << 32) | used;
            assert_eq!(native_count(id, false), Some((format!("{used}/{limit}"), None)));
        }
    }

    #[test]
    fn native_count_leaves_empty_overflow_and_oversized_labels_to_discord() {
        for id in [0, 5, 2000 << 32, (2000 << 32) | 2001, u64::MAX] {
            assert_eq!(native_count(id, true), None);
        }
        let last = 999_999_999_u64;
        assert_eq!(native_count((last << 32) | last, true), Some(("999999999/999999999".into(), Some(0xffe05258))));
    }

    #[test]
    fn native_color_uses_classic_thresholds_and_opaque_argb() {
        for (used, color) in [(999, None), (1000, Some(0xffe5b138)), (1499, Some(0xffe5b138)),
            (1500, Some(0xffe88231)), (1799, Some(0xffe88231)), (1800, Some(0xffe05258))] {
            let id = (2000 << 32) | used;
            assert_eq!(native_count(id, true).unwrap().1, color);
            assert_eq!(native_count(id, false).unwrap().1, None);
        }
    }

    #[test]
    fn counts_utf16_and_preserves_spacing_and_newlines() {
        let mut draft = Draft::new(HERE, None);
        assert!(!draft.ready());
        assert_eq!(draft.label(), "0 / 2000 · 2000 caractères restants");
        let text = " é🦊\ne\u{301} ";
        draft.edit(text.to_owned());
        assert_eq!(draft.units, 8);
        assert_eq!(draft.insertion(Some(HERE), Some(HERE)), Some(text));
        for invalid in ["", " \n ", "a\0b"] {
            draft.edit(invalid.to_owned());
            assert!(!draft.ready());
        }
    }

    #[test]
    fn only_full_nitro_uses_the_larger_limit_and_no_invalid_edit_reuses_previous_text() {
        for tier in [None, Some(-1), Some(0), Some(1), Some(2), Some(3)] {
            let limit = if tier == Some(2) { 4000 } else { 2000 };
            let mut draft = Draft::new(HERE, tier);
            draft.edit("🦊".repeat(limit / 2));
            assert!(draft.ready());
            assert!(draft.label().ends_with("Limite atteinte"));
            draft.edit("x".repeat(limit + 1));
            assert_eq!(draft.insertion(Some(HERE), Some(HERE)), None);
            assert!(draft.label().ends_with("1 caractère en trop"));
            draft.edit("x".repeat(limit - 1));
            assert!(draft.label().ends_with("1 caractère restant"));
            assert!(draft.ready());
        }
    }

    #[test]
    fn optional_color_effects_follow_classic_thresholds_for_both_tiers() {
        for premium in [Some(0), Some(2)] {
            let mut draft = Draft::new(HERE, premium);
            for (percent, color) in [(49, None), (50, Some(0xE5B138)), (74, Some(0xE5B138)),
                (75, Some(0xE88231)), (89, Some(0xE88231)), (90, Some(0xE05258)), (101, Some(0xE05258))] {
                draft.edit("x".repeat(draft.limit * percent / 100));
                assert_eq!(draft.color(true), color);
                assert_eq!(draft.color(false), None);
            }
        }
    }

    #[test]
    fn both_the_press_and_the_current_editor_must_match_the_opening_scope() {
        assert!(Target::checked(Some(1), Some(4), Some(2), None).is_none());
        assert!(Target::checked(None, Some(1), Some(2), None).is_none());
        assert!(Target::checked(Some(1), Some(1), Some(0), None).is_none());
        assert!(Target::checked(Some(1), Some(1), Some(2), None).unwrap().matches(Some(2), None));
        let mut draft = Draft::new(HERE, None);
        draft.edit("texte".to_owned());
        for after in [None, Some(Target { account: 4, ..HERE }), Some(Target { channel: 4, ..HERE }), Some(Target { guild: None, ..HERE })] {
            assert!(draft.insertion(after, Some(HERE)).is_none());
            assert!(draft.insertion(Some(HERE), after).is_none());
        }
    }
}
