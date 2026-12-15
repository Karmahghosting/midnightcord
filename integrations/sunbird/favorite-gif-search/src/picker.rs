/* SPDX-License-Identifier: GPL-3.0-or-later */

pub const TAGS_PER_PAGE: u32 = 64;
pub const PREVIOUS: u32 = 2;
pub const NEXT: u32 = 3;
pub const FIRST_ROW: u32 = 8;
pub const MAX_RESULT_ROWS: usize = 6;

pub struct ResultTags {
    pub base: u32,
    pub rows: usize,
}

pub fn page_delta(base: u32, results: Option<&ResultTags>, event: u32) -> Option<u32> {
    if let Some(results) = results {
        if let Some(delta) = event.checked_sub(results.base)
            && (matches!(delta, PREVIOUS | NEXT) || (FIRST_ROW..FIRST_ROW + results.rows as u32).contains(&delta))
        {
            return Some(delta);
        }
    }
    let delta = event.checked_sub(base).filter(|&delta| delta < TAGS_PER_PAGE)?;
    if results.is_some() && (matches!(delta, PREVIOUS | NEXT) || (FIRST_ROW..FIRST_ROW + MAX_RESULT_ROWS as u32).contains(&delta)) {
        return None;
    }
    Some(delta)
}

#[derive(Default)]
pub struct SearchRefresh(Option<u32>);

impl SearchRefresh {
    pub fn request(&mut self, page: u32) -> bool {
        self.0.replace(page) != Some(page)
    }

    pub fn finish(&mut self, page: u32) -> bool {
        if self.0 != Some(page) { return false; }
        self.0 = None;
        true
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Destination {
    Search,
    Folders,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum GifActionDestination {
    Arrange,
    SaveLocal,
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
    fn new_results_reject_queued_clicks_without_replacing_the_search_page() {
        let page = 64;
        let old = ResultTags { base: 128, rows: 4 };
        let found = ResultTags { base: 192, rows: 1 };
        assert_eq!(page_delta(page, Some(&old), old.base + FIRST_ROW + 2), Some(FIRST_ROW + 2));
        assert_eq!(page_delta(page, Some(&found), old.base + FIRST_ROW + 2), None);
        assert_eq!(page_delta(page, Some(&found), old.base + NEXT), None);
        assert_eq!(page_delta(page, Some(&found), page + FIRST_ROW), None);
        assert_eq!(page_delta(page, Some(&found), found.base + FIRST_ROW), Some(FIRST_ROW));
        assert_eq!(page_delta(page, Some(&found), found.base + FIRST_ROW + 1), None);
        assert_eq!(page_delta(page, Some(&found), page + 1), Some(1));
        assert_eq!(page_delta(page, Some(&found), page), Some(0));
    }

    #[test]
    fn typing_schedules_only_one_refresh_per_page_and_rejects_old_timers() {
        let mut refresh = SearchRefresh::default();
        assert!(refresh.request(64));
        assert!(!refresh.request(64));
        assert!(refresh.request(128));
        assert!(!refresh.finish(64));
        assert!(refresh.finish(128));
        assert!(!refresh.finish(128));
        assert!(refresh.request(128));
    }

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
        let save = Shortcut { tag: 384, account: Some(1), destination: GifActionDestination::SaveLocal };
        assert_eq!(arrange.pressed(192, Some(1)), Some(GifActionDestination::Arrange));
        assert_eq!(arrange.pressed(256, Some(1)), None);
        assert_eq!(copy.pressed(256, Some(1)), Some(GifActionDestination::CopyLink));
        assert_eq!(copy.pressed(256, Some(2)), None);
        assert_eq!(copy.pressed(256, None), None);
        assert_eq!(save.pressed(384, Some(1)), Some(GifActionDestination::SaveLocal));
        assert_eq!(save.pressed(384, Some(2)), None);
        assert_eq!(save.pressed(192, Some(1)), None);

        let reopened = Shortcut { tag: 320, account: Some(1), destination: GifActionDestination::CopyLink };
        assert_eq!(reopened.pressed(256, Some(1)), None);
    }
}
