/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::{blocked_users::Scope, journal::Room};

pub(crate) const EVENTS_PER_PAGE: usize = 3;
pub(crate) const RECENT: u32 = 0;
pub(crate) const OLDER: u32 = 1;
pub(crate) const CLOSE: u32 = 2;
pub(crate) const DIALOG: u32 = 3;
pub(crate) const CLEAR: u32 = 4;
pub(crate) const TAG_COUNT: u32 = 5;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct ClearRequest {
    pub(crate) scope: Scope,
    pub(crate) first_tag: u32,
}

impl ClearRequest {
    pub(crate) fn matches(self, scope: Scope, first_tag: u32, account: Option<u64>, room: Option<Room>) -> bool {
        self.scope == scope && self.first_tag == first_tag && account == Some(scope.account) && room == Some(scope.room)
    }
}

pub(crate) fn last_page(event_count: usize) -> usize {
    event_count.saturating_sub(1) / EVENTS_PER_PAGE
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Press {
    Page(usize),
    Close,
    Clear(ClearRequest),
}

pub(crate) fn page_press(
    scope: Scope, account: Option<u64>, room: Option<Room>, first_tag: u32, tag: u32,
    index: usize, last: usize,
) -> Option<Press> {
    if account != Some(scope.account) || room != Some(scope.room) {
        return None;
    }
    match tag.checked_sub(first_tag)? {
        RECENT => Some(Press::Page(index.saturating_sub(1))),
        OLDER => Some(Press::Page(index.saturating_add(1).min(last))),
        CLOSE => Some(Press::Close),
        CLEAR => Some(Press::Clear(ClearRequest { scope, first_tag })),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: Room = Room { channel: 2, guild: Some(3) };
    const SCOPE: Scope = Scope { account: 1, room: ROOM };

    #[test]
    fn native_views_page_only_within_the_confirmed_call() {
        let press = |tag, index| page_press(SCOPE, Some(1), Some(ROOM), 10, tag, index, 2);
        assert_eq!(press(10 + RECENT, 1), Some(Press::Page(0)));
        assert_eq!(press(10 + RECENT, 0), Some(Press::Page(0)));
        assert_eq!(press(10 + OLDER, 1), Some(Press::Page(2)));
        assert_eq!(press(10 + OLDER, 2), Some(Press::Page(2)));
        assert_eq!(press(10 + CLOSE, 2), Some(Press::Close));
        assert_eq!(press(10 + CLEAR, 2), Some(Press::Clear(ClearRequest { scope: SCOPE, first_tag: 10 })));
        assert_eq!(press(10 + DIALOG, 2), None);
        assert_eq!(press(10 + TAG_COUNT, 2), None);
        assert_eq!(press(9, 2), None);

        assert_eq!(page_press(SCOPE, Some(2), Some(ROOM), 10, 11, 0, 2), None);
        assert_eq!(page_press(SCOPE, Some(1), None, 10, 11, 0, 2), None);
        let another = Room { channel: 4, ..ROOM };
        assert_eq!(page_press(SCOPE, Some(1), Some(another), 10, 11, 0, 2), None);
    }

    #[test]
    fn clearing_requires_the_same_open_view_and_exact_live_call() {
        let clear = ClearRequest { scope: SCOPE, first_tag: 10 };
        assert!(clear.matches(SCOPE, 10, Some(1), Some(ROOM)));
        assert!(!clear.matches(SCOPE, 10 + TAG_COUNT, Some(1), Some(ROOM)));
        assert!(!clear.matches(SCOPE, 10, None, Some(ROOM)));
        assert!(!clear.matches(SCOPE, 10, Some(2), Some(ROOM)));
        assert!(!clear.matches(SCOPE, 10, Some(1), None));
        let next = Room { channel: 4, ..ROOM };
        assert!(!clear.matches(SCOPE, 10, Some(1), Some(next)));
        assert!(!clear.matches(Scope { room: next, ..SCOPE }, 10, Some(1), Some(next)));
    }

    #[test]
    fn paginates_empty_live_and_bounded_logs() {
        assert_eq!(last_page(0), 0);
        assert_eq!(last_page(3), 0);
        assert_eq!(last_page(4), 1);
        assert_eq!(last_page(48), 15);
    }
}
