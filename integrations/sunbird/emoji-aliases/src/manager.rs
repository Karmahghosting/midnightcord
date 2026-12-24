/* SPDX-License-Identifier: GPL-3.0-or-later */

pub const ROOT: u32 = 0;
pub const NAME: u32 = 1;
pub const EMOJI: u32 = 2;
pub const SAVE: u32 = 3;
pub const CLEAR: u32 = 4;
pub const FIRST_ROW: u32 = 5;
const VIEW_SIZE: u32 = 64;
const FIELD_LIMIT: usize = 128;

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Scope {
    pub account: u64,
    pub base: u32,
}

impl Scope {
    pub fn next(account: u64, previous: u32) -> Option<Self> {
        if account == 0 {
            return None;
        }
        let base = previous.checked_add(VIEW_SIZE)?;
        base.checked_add(VIEW_SIZE - 1)?;
        Some(Self { account, base })
    }

    pub fn relative(self, account: Option<u64>, tag: u32) -> Option<u32> {
        if account != Some(self.account) {
            return None;
        }
        tag.checked_sub(self.base).filter(|relative| *relative < VIEW_SIZE)
    }
}

#[derive(Default)]
pub struct Draft {
    name: Option<String>,
    emoji: Option<String>,
}

impl Draft {
    pub fn update(&mut self, field: u32, text: String) {
        let bounded = (text.len() <= FIELD_LIMIT && !text.contains(['\0', '\r', '\n'])).then_some(text);
        match field {
            NAME => self.name = bounded,
            EMOJI => self.emoji = bounded,
            _ => {}
        }
    }

    pub fn values(&self) -> Result<(&str, &str), &'static str> {
        let name = self.name.as_deref().ok_or("Indique un nom d’alias valide.")?;
        let emoji = self.emoji.as_deref().ok_or("Choisis un seul émoji Unicode ou un code Discord.")?;
        Ok((name, emoji))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aliases::Aliases;

    #[test]
    fn old_or_foreign_native_dialog_events_cannot_address_the_new_view() {
        let first = Scope::next(20, 0).unwrap();
        let second = Scope::next(20, first.base).unwrap();
        assert_eq!(first.relative(Some(20), first.base + ROOT), Some(ROOT));
        assert_eq!(first.relative(Some(20), first.base + FIRST_ROW + 31), Some(FIRST_ROW + 31));
        assert_eq!(first.relative(Some(21), first.base + SAVE), None);
        assert_eq!(first.relative(None, first.base + SAVE), None);
        assert_eq!(second.relative(Some(20), first.base + NAME), None);
        assert_eq!(first.relative(Some(20), second.base + EMOJI), None);
        assert!(Scope::next(20, u32::MAX - VIEW_SIZE).is_none());
        assert!(Scope::next(0, 0).is_none());
    }

    #[test]
    fn invalid_native_input_does_not_leave_an_earlier_value_ready_to_save() {
        let mut draft = Draft::default();
        assert!(draft.values().is_err());
        draft.update(NAME, "  Emoji_1 ".to_owned());
        draft.update(EMOJI, "👩🏽‍💻".to_owned());
        let mut aliases = Aliases::default();
        let (name, emoji) = draft.values().unwrap();
        aliases.insert(name, emoji).unwrap();
        assert_eq!(aliases.rows().collect::<Vec<_>>(), [("emoji_1", "👩🏽‍💻")]);
        draft.update(EMOJI, "🙂\n😎".to_owned());
        assert!(draft.values().is_err());
        draft.update(EMOJI, "🙂".repeat(33));
        assert!(draft.values().is_err());
        draft.update(EMOJI, "<:custom:1234>".to_owned());
        let (name, emoji) = draft.values().unwrap();
        assert!(aliases.insert(name, emoji).is_err());
        assert_eq!(aliases.rows().collect::<Vec<_>>(), [("emoji_1", "👩🏽‍💻")]);
    }
}
