/* SPDX-License-Identifier: GPL-3.0-or-later */

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Destination {
    Search,
    Folders,
}

pub struct Shortcut {
    pub tag: u32,
    pub account: Option<u64>,
    pub destination: Destination,
}

impl Shortcut {
    pub fn pressed(&self, tag: u32, foreground: Option<u64>) -> Option<Destination> {
        let account = foreground.filter(|&account| account != 0)?;
        (self.tag == tag && self.account.is_none_or(|owner| owner == account)).then_some(self.destination)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_shortcuts_resolve_only_their_own_current_tags_and_account() {
        let search = Shortcut { tag: 64, account: Some(1), destination: Destination::Search };
        let folders = Shortcut { tag: 128, account: Some(1), destination: Destination::Folders };
        assert_eq!(search.pressed(64, Some(1)), Some(Destination::Search));
        assert_eq!(folders.pressed(128, Some(1)), Some(Destination::Folders));
        assert_eq!(search.pressed(128, Some(1)), None);
        assert_eq!(folders.pressed(64, Some(1)), None);
        assert_eq!(folders.pressed(128, Some(2)), None);

        let reopened = Shortcut { tag: 192, account: Some(1), destination: Destination::Folders };
        assert_eq!(reopened.pressed(128, Some(1)), None);
    }

    #[test]
    fn shortcuts_installed_before_sign_in_require_a_real_foreground_account() {
        let shortcut = Shortcut { tag: 64, account: None, destination: Destination::Folders };
        assert_eq!(shortcut.pressed(64, None), None);
        assert_eq!(shortcut.pressed(64, Some(0)), None);
        assert_eq!(shortcut.pressed(64, Some(1)), Some(Destination::Folders));
    }
}
