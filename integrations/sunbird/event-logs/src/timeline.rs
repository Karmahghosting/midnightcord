/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cmp::Reverse;
use std::rc::Weak;

use crate::{discord_timestamp::parse_timestamp, members, mentions, relations, timeouts};
use crate::mentions::Scope;
use crate::timestamp::current_civil_time;

pub(super) use crate::members::search;

pub(super) const PAGE_SIZE: usize = 6;
const DAY: u64 = 86_400_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Category { Mentions, Members, Timeouts, Relationships }

impl Category {
    pub(super) const fn label(self) -> &'static str {
        match self {
            Self::Mentions => "Mentions",
            Self::Members => "Arrivées et départs",
            Self::Timeouts => "Exclusions temporaires",
            Self::Relationships => "Relations Discord",
        }
    }
}

#[derive(Clone, Debug)]
pub(super) enum Event {
    Mention(u32, Scope, mentions::LoggedEntry),
    Member(u32, Scope, members::Entry),
    Timeout(u32, Scope, timeouts::Entry),
    Relationship { ticket: u64, entry: relations::Entry, displayed: Weak<relations::Entry>, unread: bool },
}

impl Event {
    pub(super) fn mention_source(&self) -> Option<(u32, Scope, mentions::Entry)> {
        match self {
            Self::Mention(ticket, scope, row) if row.entry.deleted_at.is_none() => Some((*ticket, *scope, row.entry)),
            _ => None,
        }
    }

    pub(super) fn unread(&self) -> bool {
        match self {
            Self::Mention(_, _, row) => row.unread,
            Self::Relationship { unread, .. } => *unread,
            _ => false,
        }
    }

    pub(super) fn category(&self) -> Category {
        match self {
            Self::Mention(..) => Category::Mentions,
            Self::Member(..) => Category::Members,
            Self::Timeout(..) => Category::Timeouts,
            Self::Relationship { .. } => Category::Relationships,
        }
    }

    pub(super) fn at(&self) -> u64 {
        match self {
            Self::Mention(_, _, row) => row.entry.deleted_at.unwrap_or(row.entry.at),
            Self::Member(_, _, entry) => entry.at,
            Self::Timeout(_, _, entry) => entry.at,
            Self::Relationship { entry, .. } => entry.at,
        }
    }

    pub(super) fn room(&self) -> Option<Scope> {
        match self {
            Self::Mention(_, room, _) | Self::Member(_, room, _) | Self::Timeout(_, room, _) => Some(*room),
            Self::Relationship { .. } => None,
        }
    }

    pub(super) fn title(&self) -> &'static str {
        match self {
            Self::Mention(_, _, row) if row.entry.deleted_at.is_some() => "Mention supprimée",
            Self::Mention(_, _, row) if row.entry.kind == mentions::Kind::Edited => "Mention dans un message modifié",
            Self::Mention(..) => "Mention directe",
            Self::Member(_, _, entry) => entry.kind.label(),
            Self::Timeout(_, _, entry) => entry.kind.label(),
            Self::Relationship { entry, .. } => entry.relation.kind.label(entry.removed),
        }
    }

    pub(super) fn detail(&self) -> Option<String> {
        match self {
            Self::Mention(..) => None,
            Self::Member(_, _, entry) => Some(entry.label.clone()),
            Self::Timeout(_, _, timeouts::Entry { deadline: timeouts::Deadline::At(at), .. }) =>
                utc(*at).map(|time| format!("Jusqu’au {time}")),
            Self::Timeout(..) => None,
            Self::Relationship { entry, .. } => entry.relation.name.clone().or_else(|| Some(entry.user.to_string())),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Period {
    start: u64,
    end: u64,
}

impl Period {
    pub(super) fn parse(text: &str) -> Option<Self> {
        if !matches!(text.len(), 10 | 22) { return None; }
        let (first, last) = text.split_once("..").unwrap_or((text, text));
        if first.len() != 10 || last.len() != 10 { return None; }
        let (start, _) = parse_timestamp(&format!("{first}T00:00:00Z"))?;
        let (last, _) = parse_timestamp(&format!("{last}T00:00:00Z"))?;
        let end = last.checked_add(DAY)?;
        (start <= last).then_some(Self { start, end })
    }

    fn contains(self, at: u64) -> bool { (self.start..self.end).contains(&at) }
}

pub(super) fn utc(at: u64) -> Option<String> {
    current_civil_time(at, 0).map(|time| format!("{time}:{:02} UTC", at / 1000 % 60))
}

pub(super) fn filtered(mut entries: Vec<Event>, category: Option<Category>, search: &str, period: Option<Period>, server_only: bool)
    -> Vec<Event>
{
    let search = search.trim().to_lowercase();
    entries.retain(|entry| {
        category.is_none_or(|category| entry.category() == category)
            && (!server_only || entry.room().is_some())
            && period.is_none_or(|period| period.contains(entry.at()))
            && (search.is_empty() || entry.title().to_lowercase().contains(&search)
                || entry.category().label().to_lowercase().contains(&search)
                || entry.detail().is_some_and(|text| text.to_lowercase().contains(&search)))
    });
    entries.sort_by_key(|row| Reverse(row.at()));
    entries
}

pub(super) fn page(entries: &[Event], requested: usize) -> (usize, usize, &[Event]) {
    let pages = entries.len().div_ceil(PAGE_SIZE).max(1);
    let index = requested.min(pages - 1);
    let start = index * PAGE_SIZE;
    (index, pages, &entries[start..entries.len().min(start + PAGE_SIZE)])
}

pub(super) fn unread_rows(entries: &[Event]) -> impl Iterator<Item = &Event> {
    entries.iter().filter(|entry| entry.unread())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCOPE: Scope = Scope { account: 1, channel: 2, guild: 3 };
    const MIDNIGHT: u64 = 1_798_761_600_000;

    #[test]
    fn only_a_live_mention_on_the_selected_page_has_an_exact_source() {
        let rows: Vec<_> = (0..PAGE_SIZE as u64 + 2).map(|row| match row {
            1 => relationship(MIDNIGHT + row),
            _ => Event::Mention(2, SCOPE, mentions::LoggedEntry {
                entry: mentions::Entry { message: 100 + row, author: 7, at: MIDNIGHT + row, kind: mentions::Kind::New,
                    deleted_at: (row == 2).then_some(MIDNIGHT + row) },
                revision: row + 1,
                unread: true,
            }),
        }).collect();
        let (_, _, first) = page(&rows, 0);
        assert_eq!(first[0].mention_source().map(|(ticket, scope, entry)| (ticket, scope, entry.message)), Some((2, SCOPE, 100)));
        assert!(first[1].mention_source().is_none());
        assert!(first[2].mention_source().is_none());
        assert!(first.get(PAGE_SIZE).is_none());

        let (_, _, next) = page(&rows, 1);
        let (_, scope, selected) = next[0].mention_source().unwrap();
        assert_eq!(scope.discord_url(selected.message), "discord://-/channels/3/2/106");
        let mut pending = mentions::SourceRequest::new(selected).unwrap();
        assert!(!pending.permits(first[0].mention_source().map(|(_, _, entry)| entry)));
        assert!(pending.permits(Some(selected)));
        pending.invalidate(selected.message, None);
        assert!(!pending.permits(Some(selected)));
    }

    fn mention(at: u64, deleted_at: Option<u64>) -> Event {
        Event::Mention(2, SCOPE, mentions::LoggedEntry {
            entry: mentions::Entry { message: 4, author: 5, at, kind: mentions::Kind::New, deleted_at },
            revision: at,
            unread: true,
        })
    }

    fn relationship(at: u64) -> Event {
        Event::Relationship {
            ticket: 10,
            entry: relations::Entry {
                user: 7, relation: relations::Relation { kind: relations::Kind::Friend, name: Some("Élise".to_owned()) },
                removed: false, at,
            },
            displayed: Weak::new(),
            unread: true,
        }
    }

    fn member(at: u64) -> Event {
        let mut journal = members::Journal::new(at);
        assert!(journal.offer(members::Kind::Left, 100_000_000_000_000_001, ["Alice", ""], at, None));
        let reading = journal.begin().unwrap();
        assert!(journal.finish(reading, members::Witness::Absent));
        Event::Member(7, SCOPE, journal.page(None, "", 0).rows[0].entry.clone())
    }

    #[test]
    fn timelines_order_interleaved_sources_and_show_only_minimal_event_details() {
        let timeout = Event::Timeout(6, SCOPE, timeouts::Entry {
            id: 8, at: MIDNIGHT - 1, kind: timeouts::Kind::Lifted, deadline: timeouts::Deadline::Clear,
        });
        let rows = vec![timeout, mention(MIDNIGHT + 1, None), relationship(MIDNIGHT), member(MIDNIGHT + 2)];
        assert_eq!(filtered(rows.clone(), None, "", None, false).iter().map(Event::category).collect::<Vec<_>>(),
            [Category::Members, Category::Mentions, Category::Relationships, Category::Timeouts]);
        assert_eq!(filtered(rows.clone(), None, "EXCLUSIONS", None, true).len(), 1);
        assert_eq!(filtered(rows.clone(), Some(Category::Relationships), "éLISE", None, false).len(), 1);
        assert!(filtered(rows.clone(), Some(Category::Relationships), "", None, true).is_empty());
        assert_eq!(filtered(rows.clone(), Some(Category::Members), "alice", None, true).len(), 1);
        assert_eq!(rows.iter().map(|event| match event {
            Event::Mention(ticket, _, _) | Event::Member(ticket, _, _) | Event::Timeout(ticket, _, _) => u64::from(*ticket),
            Event::Relationship { ticket, .. } => *ticket,
        }).collect::<Vec<_>>(), [6, 2, 10, 7]);
        assert!(rows[1].detail().is_none());
        let removed = mention(MIDNIGHT - DAY, Some(MIDNIGHT + 1));
        assert_eq!(removed.title(), "Mention supprimée");
        assert_eq!(removed.at(), MIDNIGHT + 1);
    }

    #[test]
    fn unread_targets_are_limited_to_the_selected_page_and_read_capable_sources() {
        let mut contacts = relations::Journal::new(Default::default());
        for (user, at) in [(7, MIDNIGHT - 1), (8, MIDNIGHT + 4)] {
            let change = relations::Change::Added(relations::Kind::Friend);
            let token = contacts.begin(user, &change).unwrap();
            let contact = relations::Relation { kind: relations::Kind::Friend, name: None };
            contacts.apply(user, token, change, at, Some((1, Some(contact))));
        }
        let contact = |index: usize| {
            let row = &contacts.entries[index];
            Event::Relationship {
                ticket: 10, entry: row.entry.as_ref().clone(), displayed: std::rc::Rc::downgrade(&row.entry), unread: row.unread,
            }
        };
        let Event::Mention(ticket, scope, mut read) = mention(MIDNIGHT + 3, None) else { unreachable!() };
        read.unread = false;
        let rows = vec![
            mention(MIDNIGHT + 5, None), contact(0), Event::Mention(ticket, scope, read),
            member(MIDNIGHT + 2), Event::Timeout(6, SCOPE, timeouts::Entry {
                id: 8, at: MIDNIGHT + 1, kind: timeouts::Kind::Lifted, deadline: timeouts::Deadline::Clear,
            }), mention(MIDNIGHT, Some(MIDNIGHT + 1)), contact(1),
        ];
        let (_, _, visible) = page(&rows, 0);
        assert_eq!(unread_rows(visible).map(Event::category).collect::<Vec<_>>(),
            [Category::Mentions, Category::Relationships, Category::Mentions]);
        for event in unread_rows(visible) {
            if let Event::Relationship { displayed, .. } = event { contacts.mark_read(displayed); }
        }
        assert!(!contacts.entries[0].unread);
        assert!(contacts.entries[1].unread);
        let (_, _, next) = page(&rows, 1);
        assert_eq!(unread_rows(next).map(Event::at).collect::<Vec<_>>(), [MIDNIGHT - 1]);
    }

    #[test]
    fn checks_utc_calendar_ranges_and_bounded_page_selection() {
        let date = Period::parse("2027-01-01").unwrap();
        assert!(!date.contains(MIDNIGHT - 1));
        assert!(date.contains(MIDNIGHT));
        assert!(date.contains(MIDNIGHT + DAY - 1));
        assert!(!date.contains(MIDNIGHT + DAY));
        assert!(Period::parse("2026-12-31..2027-01-02").unwrap().contains(MIDNIGHT + DAY));
        for invalid in ["2027-02-29", "2026-13-01", "2027-01-01..2026-12-31", "2027-01-01..2027-01-0"] {
            assert!(Period::parse(invalid).is_none());
        }
        assert!(search("Alice\u{202e}".to_owned()).is_none());
        assert!(search("x".repeat(129)).is_none());
        let rows = (0..13).map(|at| mention(at, None)).collect::<Vec<_>>();
        let (index, pages, rows) = page(&rows, usize::MAX);
        assert_eq!((index, pages, rows.len()), (2, 3, 1));
        assert_eq!(page(&[], 50).0, 0);
    }
}
