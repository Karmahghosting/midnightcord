/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::num::NonZeroU64;

use crate::{blocked_users::Scope, journal::{Action, Entry, Journal, Room}, timestamp::{CivilTime, format_for}};

pub(crate) const EVENTS_PER_PAGE: usize = 3;
pub(crate) const RECENT: u32 = 0;
pub(crate) const OLDER: u32 = 1;
pub(crate) const CLOSE: u32 = 2;
pub(crate) const DIALOG: u32 = 3;
pub(crate) const CLEAR: u32 = 4;
pub(crate) const SOUNDS: u32 = 5;
pub(crate) const TAG_COUNT: u32 = 6;
const SECONDS_PER_DAY: i64 = 86_400;

pub(crate) struct RowTime {
    pub(crate) time: String,
    pub(crate) heading: Option<String>,
}

pub(crate) struct PageCalendar {
    now_ms: u64,
    now_offset: Option<i32>,
    previous_day: Option<(i64, &'static str)>,
}

impl PageCalendar {
    pub(crate) fn new(now_ms: u64, now_offset: Option<i32>) -> Self {
        Self { now_ms, now_offset, previous_day: None }
    }

    pub(crate) fn row(&mut self, at_ms: u64, event_offset: Option<i32>) -> Option<RowTime> {
        let supported_offset = |offset: i32| i64::from(offset).abs() < SECONDS_PER_DAY;
        let shifted = |value: u64, offset: i32| {
            (value != 0).then(|| (value / 1000) as i64 + i64::from(offset))
        };
        let local = event_offset.filter(|&offset| supported_offset(offset)).and_then(|offset| {
            let seconds = shifted(at_ms, offset)?;
            Some((seconds, CivilTime::from_local_epoch(seconds)?))
        });
        let (seconds, civil, today_offset, zone) = if let Some((seconds, civil)) = local {
            (seconds, civil, self.now_offset.filter(|&offset| supported_offset(offset)), "")
        } else {
            let seconds = shifted(at_ms, 0)?;
            (seconds, CivilTime::from_local_epoch(seconds)?, Some(0), " UTC")
        };
        let day = seconds.div_euclid(SECONDS_PER_DAY);
        let today = today_offset.and_then(|offset| shifted(self.now_ms, offset))
            .is_some_and(|now| now.div_euclid(SECONDS_PER_DAY) == day);
        let time = seconds.rem_euclid(SECONDS_PER_DAY);
        let time = if today {
            format!("{:02}:{:02}:{:02}{zone}", time / 3600, time / 60 % 60, time % 60)
        } else {
            format!("{civil}:{:02}{zone}", time % 60)
        };
        let heading = if self.previous_day.replace((day, zone)) != Some((day, zone)) {
            format_for("D").map(|format| {
                let date = civil.preview(format, (at_ms / 1000) as i64, (self.now_ms / 1000) as i64);
                format!("{date}{zone}")
            })
        } else {
            None
        };
        Some(RowTime { time, heading })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SoundAction {
    Copy,
    SaveOriginal,
    SaveWav,
    Preview,
}

pub(crate) fn sound_actions(preview: bool) -> &'static [SoundAction] {
    if preview {
        &[SoundAction::Copy, SoundAction::SaveOriginal, SoundAction::SaveWav, SoundAction::Preview]
    } else {
        &[SoundAction::Copy, SoundAction::SaveOriginal, SoundAction::SaveWav]
    }
}

pub(crate) fn sound_choice(choice: usize, preview: bool) -> (usize, SoundAction) {
    let actions = sound_actions(preview);
    (choice / actions.len(), actions[choice % actions.len()])
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct ViewToken {
    pub(crate) scope: Scope,
    pub(crate) first_tag: u32,
}

impl ViewToken {
    pub(crate) fn matches(self, scope: Scope, first_tag: u32, account: Option<u64>, room: Option<Room>) -> bool {
        self.scope == scope && self.first_tag == first_tag && account == Some(scope.account) && room == Some(scope.room)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct SoundRequest {
    pub(crate) view: ViewToken,
    pub(crate) page: usize,
    pub(crate) revision: u64,
}

impl SoundRequest {
    pub(crate) fn selection(
        self, view: ViewToken, account: Option<u64>, displayed: Option<Room>,
        journal: &Journal, page: usize, choice: usize,
    ) -> Option<(u64, NonZeroU64)> {
        if !self.view.matches(view.scope, view.first_tag, account, journal.room(account))
            || displayed != Some(view.scope.room) || view.scope.room.guild.is_none()
            || self.page != page || self.revision != journal.revision()
        {
            return None;
        }
        sound_rows(journal, page).nth(choice).map(|(_, entry, id)| (entry.user, id))
    }
}

#[derive(Clone, Copy)]
pub(crate) struct InlineSoundPage {
    pub(crate) request: SoundRequest,
    pub(crate) preview: bool,
    first_tag: u32,
    count: u32,
}

impl InlineSoundPage {
    pub(crate) fn allocate(request: SoundRequest, journal: &Journal, preview: bool, next_tag: &mut u32) -> Option<Self> {
        let count = sound_rows(journal, request.page).count() as u32;
        if count == 0 { return None; }
        let first_tag = *next_tag;
        *next_tag = first_tag.checked_add(count * 2)?;
        Some(Self { request, preview, first_tag, count })
    }

    pub(crate) fn tags(self, choice: u32) -> Option<(Option<u32>, u32)> {
        if choice >= self.count { return None; }
        let tag = self.first_tag + choice * 2;
        Some((self.preview.then_some(tag), tag + 1))
    }

    pub(crate) fn press(self, tag: u32) -> Option<(usize, SoundAction)> {
        let offset = tag.checked_sub(self.first_tag)?;
        if offset >= self.count * 2 { return None; }
        let action = if offset % 2 == 1 {
            SoundAction::SaveOriginal
        } else if self.preview {
            SoundAction::Preview
        } else {
            return None;
        };
        Some((offset as usize / 2, action))
    }
}

pub(crate) fn page_entries(journal: &Journal, index: usize) -> impl Iterator<Item = &Entry> {
    journal.entries().rev().skip(index.saturating_mul(EVENTS_PER_PAGE)).take(EVENTS_PER_PAGE)
}

pub(crate) fn sound_rows(journal: &Journal, index: usize) -> impl Iterator<Item = (usize, &Entry, NonZeroU64)> {
    page_entries(journal, index).enumerate().filter_map(|(row, entry)| match entry.action {
        Action::Soundboard(Some(id)) => Some((row, entry, id)),
        _ => None,
    })
}

pub(crate) fn last_page(event_count: usize) -> usize {
    event_count.saturating_sub(1) / EVENTS_PER_PAGE
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Press {
    Page(usize),
    Close,
    Clear(ViewToken),
    Sound(ViewToken),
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
        CLEAR => Some(Press::Clear(ViewToken { scope, first_tag })),
        SOUNDS => Some(Press::Sound(ViewToken { scope, first_tag })),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{Filters, Location};

    const ROOM: Room = Room { channel: 2, guild: Some(3) };
    const SCOPE: Scope = Scope { account: 1, room: ROOM };
    const AFTER_DST: u64 = 1_774_746_000_000;

    fn wall_time(at_ms: u64, event_offset: Option<i32>, now_ms: u64, now_offset: Option<i32>) -> Option<String> {
        PageCalendar::new(now_ms, now_offset).row(at_ms, event_offset).map(|row| row.time)
    }

    #[test]
    fn formats_the_event_and_current_day_with_their_own_offsets() {
        assert_eq!(wall_time(172_791_000, Some(3600), 172_810_000, Some(7200)).as_deref(), Some("00:59:51"));
        assert_eq!(wall_time(82_800_000, Some(-7200), 90_000_000, Some(7200)).as_deref(), Some("1970-01-01 21:00:00"));
        assert_eq!(wall_time(90_000_000, Some(3600), 100_000_000, None).as_deref(), Some("1970-01-02 02:00:00"));
    }

    #[test]
    fn shows_utc_when_the_event_has_no_usable_local_offset() {
        assert_eq!(wall_time(172_791_000, None, 172_810_000, Some(7200)).as_deref(), Some("1970-01-02 23:59:51 UTC"));
        assert_eq!(wall_time(90_000_000, Some(86_400), 100_000_000, Some(7200)).as_deref(), Some("01:00:00 UTC"));
        assert_eq!(wall_time(1_000, Some(-3600), 2_000, Some(-3600)).as_deref(), Some("00:00:01 UTC"));
        assert_eq!(wall_time(0, None, 90_000_000, None), None);
        assert_eq!(wall_time(u64::MAX, Some(0), 90_000_000, Some(0)), None);
    }

    #[test]
    fn separates_local_midnight_but_keeps_both_offsets_of_the_same_dst_day_together() {
        let mut page = PageCalendar::new(AFTER_DST + 60_000, Some(7200));
        let after = page.row(AFTER_DST, Some(7200)).unwrap();
        assert_eq!(after.heading.as_deref(), Some("29 mars 2026"));
        assert_eq!(after.time, "03:00:00");
        let before = page.row(AFTER_DST - 1_000, Some(3600)).unwrap();
        assert_eq!(before.heading, None);
        assert_eq!(before.time, "01:59:59");
        let midnight = page.row(1_774_738_800_000, Some(3600)).unwrap();
        assert_eq!(midnight.heading, None);
        assert_eq!(midnight.time, "00:00:00");
        let previous = page.row(1_774_738_799_000, Some(3600)).unwrap();
        assert_eq!(previous.heading.as_deref(), Some("28 mars 2026"));
        assert_eq!(previous.time, "2026-03-28 23:59:59");
    }

    #[test]
    fn a_new_page_titles_its_first_date_and_fallback_has_its_own_utc_header() {
        let mut page = PageCalendar::new(AFTER_DST + 60_000, Some(7200));
        assert_eq!(page.row(AFTER_DST, Some(7200)).unwrap().heading.as_deref(), Some("29 mars 2026"));
        let utc = page.row(AFTER_DST - 1_000, None).unwrap();
        assert_eq!(utc.heading.as_deref(), Some("29 mars 2026 UTC"));
        assert_eq!(utc.time, "00:59:59 UTC");
        assert_eq!(page.row(AFTER_DST - 2_000, Some(86_400)).unwrap().heading, None);

        let mut older_page = PageCalendar::new(AFTER_DST + 60_000, Some(7200));
        let first = older_page.row(AFTER_DST - 3_000, None).unwrap();
        assert_eq!(first.heading.as_deref(), Some("29 mars 2026 UTC"));
        assert_eq!(first.time, "00:59:57 UTC");
    }

    #[test]
    fn native_views_page_only_within_the_confirmed_call() {
        let press = |tag, index| page_press(SCOPE, Some(1), Some(ROOM), 10, tag, index, 2);
        assert_eq!(press(10 + RECENT, 1), Some(Press::Page(0)));
        assert_eq!(press(10 + RECENT, 0), Some(Press::Page(0)));
        assert_eq!(press(10 + OLDER, 1), Some(Press::Page(2)));
        assert_eq!(press(10 + OLDER, 2), Some(Press::Page(2)));
        assert_eq!(press(10 + CLOSE, 2), Some(Press::Close));
        assert_eq!(press(10 + CLEAR, 2), Some(Press::Clear(ViewToken { scope: SCOPE, first_tag: 10 })));
        assert_eq!(press(10 + SOUNDS, 2), Some(Press::Sound(ViewToken { scope: SCOPE, first_tag: 10 })));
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
        let clear = ViewToken { scope: SCOPE, first_tag: 10 };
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

    #[test]
    fn sound_choices_keep_copy_save_and_preview_bound_to_their_rows() {
        assert_eq!(sound_choice(0, false), (0, SoundAction::Copy));
        assert_eq!(sound_choice(1, false), (0, SoundAction::SaveOriginal));
        assert_eq!(sound_choice(2, false), (0, SoundAction::SaveWav));
        assert_eq!(sound_choice(3, false), (1, SoundAction::Copy));
        assert_eq!(sound_choice(3, true), (0, SoundAction::Preview));
        assert_eq!(sound_choice(4, true), (1, SoundAction::Copy));
        assert_eq!(sound_choice(5, true), (1, SoundAction::SaveOriginal));
        assert_eq!(sound_choice(6, true), (1, SoundAction::SaveWav));
        assert_eq!(sound_choice(7, true), (1, SoundAction::Preview));
    }

    #[test]
    fn copying_uses_only_sound_ids_from_the_still_visible_page_and_view() {
        let mut journal = Journal::default();
        journal.set_account(Some(1));
        journal.ready(1, 123);
        journal.own_state(1, 123, Location::Joined(ROOM), 1_000, false);
        let filters = Filters { soundboard: true, ..Filters::default() };
        journal.soundboard(1, ROOM, 1, NonZeroU64::new(1), 1_001, filters);
        journal.soundboard(1, ROOM, 1, NonZeroU64::new(42), 1_002, filters);
        journal.soundboard(1, ROOM, 1, None, 1_003, filters);
        journal.soundboard(1, ROOM, 1, NonZeroU64::new(123), 1_004, filters);
        let view = ViewToken { scope: SCOPE, first_tag: 10 };
        let request = SoundRequest { view, page: 0, revision: journal.revision() };
        assert_eq!(
            sound_rows(&journal, 0).map(|(row, _, id)| (row, id.get())).collect::<Vec<_>>(),
            [(0, 123), (2, 42)]
        );
        assert_eq!(request.selection(view, Some(1), Some(ROOM), &journal, 0, 1), Some((1, NonZeroU64::new(42).unwrap())));
        assert_eq!(request.selection(view, Some(1), Some(ROOM), &journal, 0, 2), None);
        assert_eq!(request.selection(view, Some(1), Some(ROOM), &journal, 1, 0), None);
        assert_eq!(request.selection(view, Some(2), Some(ROOM), &journal, 0, 0), None);
        assert_eq!(request.selection(view, None, Some(ROOM), &journal, 0, 0), None);
        assert_eq!(request.selection(view, Some(1), None, &journal, 0, 0), None);
        assert_eq!(request.selection(ViewToken { first_tag: 16, ..view }, Some(1), Some(ROOM), &journal, 0, 0), None);
        journal.drop_sound_links();
        assert!(sound_rows(&journal, 0).next().is_none());
        assert_eq!(journal.entries().count(), 4);
        assert_eq!(request.selection(view, Some(1), Some(ROOM), &journal, 0, 0), None);
        journal.clear_entries();
        assert_eq!(request.selection(view, Some(1), Some(ROOM), &journal, 0, 0), None);
    }

    #[test]
    fn inline_buttons_bind_to_the_rendered_sound_and_reject_a_changed_page() {
        let mut journal = Journal::default();
        journal.set_account(Some(1));
        journal.ready(1, 123);
        journal.own_state(1, 123, Location::Joined(ROOM), 1_000, false);
        let filters = Filters { soundboard: true, ..Filters::default() };
        journal.soundboard(1, ROOM, 1, NonZeroU64::new(42), 1_001, filters);
        journal.soundboard(1, ROOM, 1, None, 1_002, filters);
        journal.soundboard(1, ROOM, 1, NonZeroU64::new(99), 1_003, filters);
        let view = ViewToken { scope: SCOPE, first_tag: 10 };
        let request = SoundRequest { view, page: 0, revision: journal.revision() };
        let mut next_tag = view.first_tag + TAG_COUNT;
        let original = InlineSoundPage::allocate(request, &journal, true, &mut next_tag).unwrap();
        let (play, save) = original.tags(1).unwrap();
        assert_eq!(original.press(play.unwrap()), Some((1, SoundAction::Preview)));
        let (choice, action) = original.press(save).unwrap();
        assert_eq!(action, SoundAction::SaveOriginal);
        assert_eq!(original.request.selection(view, Some(1), Some(ROOM), &journal, 0, choice),
            Some((1, NonZeroU64::new(42).unwrap())));
        assert_eq!(original.tags(2), None);
        assert_eq!(original.press(view.first_tag + SOUNDS), None);
        assert_eq!(original.press(next_tag), None);
        assert_eq!(original.request.selection(view, Some(1), Some(ROOM), &journal, 1, choice), None);

        journal.soundboard(1, ROOM, 1, NonZeroU64::new(123), 1_004, filters);
        assert_eq!(original.request.selection(view, Some(1), Some(ROOM), &journal, 0, choice), None);
        let request = SoundRequest { revision: journal.revision(), ..request };
        let replacement = InlineSoundPage::allocate(request, &journal, false, &mut next_tag).unwrap();
        assert_eq!(replacement.press(save), None);
        let (play, new_save) = replacement.tags(1).unwrap();
        assert_eq!(play, None);
        assert_eq!(replacement.press(new_save - 1), None);
        assert_eq!(replacement.press(new_save), Some((1, SoundAction::SaveOriginal)));
        assert_eq!(replacement.request.selection(view, Some(1), Some(ROOM), &journal, 0, choice),
            Some((1, NonZeroU64::new(99).unwrap())));
        assert_eq!(replacement.request.selection(view, Some(2), Some(ROOM), &journal, 0, choice), None);
        assert_eq!(replacement.request.selection(view, Some(1), None, &journal, 0, choice), None);

        let mut exhausted = u32::MAX;
        assert!(InlineSoundPage::allocate(request, &journal, true, &mut exhausted).is_none());
        assert_eq!(exhausted, u32::MAX);
        journal.drop_sound_links();
        let spent = next_tag;
        assert!(InlineSoundPage::allocate(request, &journal, true, &mut next_tag).is_none());
        assert_eq!(next_tag, spent);
    }
}
