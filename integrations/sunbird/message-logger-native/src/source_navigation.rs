/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use crate::journal::{Entry, Kind};

const MIN_SNOWFLAKE: u64 = 10_000_000_000_000_000;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Destination { Message, Channel }

impl Destination {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Message => "Ouvrir le message dans Discord",
            Self::Channel => "Ouvrir le salon dans Discord",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct SourceEntry {
    pub(crate) message: u64,
    pub(crate) author: u64,
    pub(crate) destination: Destination,
    at: u64,
}

impl SourceEntry {
    pub(crate) fn from_entry(entry: &Entry) -> Option<Self> {
        let destination = match entry.kind {
            Kind::Edited => Destination::Message,
            Kind::Deleted => Destination::Channel,
            Kind::Followed => return None,
        };
        if entry.message < MIN_SNOWFLAKE || entry.author < MIN_SNOWFLAKE { return None; }
        Some(Self { message: entry.message, author: entry.author, destination, at: entry.at })
    }

    pub(crate) fn url(self, guild: Option<u64>, channel: u64) -> Option<String> {
        if channel < MIN_SNOWFLAKE || guild.is_some_and(|id| id < MIN_SNOWFLAKE) { return None; }
        let server = guild.map_or_else(|| "@me".to_owned(), |id| id.to_string());
        let room = format!("discord://-/channels/{server}/{channel}");
        Some(match self.destination {
            Destination::Message => format!("{room}/{}", self.message),
            Destination::Channel => room,
        })
    }
}

pub(crate) struct SourcePage {
    tag: u32,
    rows: Vec<Option<SourceEntry>>,
}

impl SourcePage {
    pub(crate) fn new(tag: u32, entries: &[&Entry]) -> Option<Self> {
        let mut shown = BTreeSet::new();
        let rows: Vec<_> = entries.iter().map(|entry| {
            SourceEntry::from_entry(entry).filter(|source| shown.insert((source.message, source.destination)))
        }).collect();
        rows.iter().any(Option::is_some).then_some(Self { tag, rows })
    }

    pub(crate) fn action_at(&self, index: usize) -> Option<(u32, Destination)> {
        let destination = self.rows.get(index)?.as_ref()?.destination;
        Some((self.tag.checked_add(u32::try_from(index).ok()?)?, destination))
    }

    pub(crate) fn selection(&self, action: u32) -> Option<SourceEntry> {
        self.rows.get(action.checked_sub(self.tag)? as usize).copied().flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MESSAGE: u64 = 123456789012345678;
    const AUTHOR: u64 = 223456789012345678;
    const CHANNEL: u64 = 323456789012345678;
    const GUILD: u64 = 423456789012345678;

    fn row(kind: Kind) -> Entry {
        Entry { message: MESSAGE, author: AUTHOR, at: 1, kind, before: None, after: None, has_link: None, ghost_mention: None, media: None }
    }

    #[test]
    fn the_fixed_discord_route_contains_a_message_only_for_edits() {
        let edited = SourceEntry::from_entry(&row(Kind::Edited)).unwrap();
        let deleted = SourceEntry::from_entry(&row(Kind::Deleted)).unwrap();
        assert_eq!(edited.destination.label(), "Ouvrir le message dans Discord");
        assert_eq!(deleted.destination.label(), "Ouvrir le salon dans Discord");
        assert_eq!(edited.url(Some(GUILD), CHANNEL).unwrap(), format!("discord://-/channels/{GUILD}/{CHANNEL}/{MESSAGE}"));
        assert_eq!(edited.url(None, CHANNEL).unwrap(), format!("discord://-/channels/@me/{CHANNEL}/{MESSAGE}"));
        assert_eq!(deleted.url(Some(GUILD), CHANNEL).unwrap(), format!("discord://-/channels/{GUILD}/{CHANNEL}"));
        assert_eq!(deleted.url(None, CHANNEL).unwrap(), format!("discord://-/channels/@me/{CHANNEL}"));
        assert!(edited.url(Some(0), CHANNEL).is_none());
        assert!(edited.url(None, 0).is_none());
        assert!(SourceEntry::from_entry(&row(Kind::Followed)).is_none());
        assert!(SourceEntry::from_entry(&Entry { author: 0, ..row(Kind::Edited) }).is_none());
    }

    #[test]
    fn actions_map_to_rendered_rows_and_deduplicate_the_same_destination() {
        let followed = row(Kind::Followed);
        let edited = row(Kind::Edited);
        let newer = Entry { at: edited.at + 1, ..edited.clone() };
        let deleted = row(Kind::Deleted);
        let page = SourcePage::new(32, &[&followed, &edited, &newer, &deleted]).unwrap();
        assert!(page.action_at(0).is_none());
        assert!(page.action_at(1).is_some_and(|(tag, destination)| tag == 33 && destination == Destination::Message));
        assert!(page.action_at(2).is_none());
        assert!(page.action_at(3).is_some_and(|(tag, destination)| tag == 35 && destination == Destination::Channel));
        assert!(page.selection(33) == SourceEntry::from_entry(&edited));
        assert!(page.selection(35) == SourceEntry::from_entry(&deleted));
        for stale in [31, 32, 34, 36, u32::MAX] { assert!(page.selection(stale).is_none()); }
    }
}
