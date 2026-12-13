/* SPDX-License-Identifier: GPL-3.0-or-later */

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Destination {
    Search,
    Folders,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum GifActionDestination {
    Arrange,
    CopyLink,
}

pub struct Shortcut<T> {
    pub tag: u32,
    pub account: Option<u64>,
    pub destination: T,
}

impl<T: Copy> Shortcut<T> {
    pub fn pressed(&self, tag: u32, foreground: Option<u64>) -> Option<T> {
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

    #[test]
    fn gif_menu_items_ignore_old_tags_and_other_accounts() {
        let arrange = Shortcut { tag: 192, account: Some(1), destination: GifActionDestination::Arrange };
        let copy = Shortcut { tag: 256, account: Some(1), destination: GifActionDestination::CopyLink };
        assert_eq!(arrange.pressed(192, Some(1)), Some(GifActionDestination::Arrange));
        assert_eq!(arrange.pressed(256, Some(1)), None);
        assert_eq!(copy.pressed(256, Some(1)), Some(GifActionDestination::CopyLink));
        assert_eq!(copy.pressed(256, Some(2)), None);
        assert_eq!(copy.pressed(256, None), None);

        let reopened = Shortcut { tag: 320, account: Some(1), destination: GifActionDestination::CopyLink };
        assert_eq!(reopened.pressed(256, Some(1)), None);
    }
}
