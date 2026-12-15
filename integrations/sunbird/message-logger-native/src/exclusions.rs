/* SPDX-License-Identifier: GPL-3.0-or-later */

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

const VERSION: u8 = 1;
const KEY_PREFIX: &str = "midnightcord.message-journal-exclusions.native.v1";
const MIN_ID: u64 = 10_000_000_000_000_000;
pub(crate) const MAX_IDS: usize = 40;
pub(crate) const MAX_INPUT_BYTES: usize = MAX_IDS * 22;
const MAX_RECORD_BYTES: usize = 4 * (MAX_IDS * 23 + 1) + 128;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ListKind {
    Authors,
    Channels,
    Guilds,
    AllowedAuthors,
}

#[derive(Clone, Default, PartialEq, Eq, Debug)]
pub(crate) struct Exclusions {
    pub(crate) authors: BTreeSet<u64>,
    pub(crate) channels: BTreeSet<u64>,
    pub(crate) guilds: BTreeSet<u64>,
    pub(crate) allowed_authors: BTreeSet<u64>,
}

impl Exclusions {
    pub(crate) fn text(&self, kind: ListKind) -> String {
        let ids = match kind {
            ListKind::Authors => &self.authors,
            ListKind::Channels => &self.channels,
            ListKind::Guilds => &self.guilds,
            ListKind::AllowedAuthors => &self.allowed_authors,
        };
        ordered_ids(ids).join(", ")
    }

    pub(crate) fn replace(&mut self, kind: ListKind, ids: BTreeSet<u64>) -> bool {
        if !valid_set(&ids) { return false; }
        let list = match kind {
            ListKind::Authors => &mut self.authors,
            ListKind::Channels => &mut self.channels,
            ListKind::Guilds => &mut self.guilds,
            ListKind::AllowedAuthors => &mut self.allowed_authors,
        };
        *list = ids;
        true
    }

    pub(crate) fn allows_author(&self, author: u64, channel: u64, guild: Option<u64>) -> bool {
        author >= MIN_ID && channel >= MIN_ID && guild.is_none_or(|id| id >= MIN_ID)
            && !self.authors.contains(&author)
            && (self.allowed_authors.is_empty() || self.allowed_authors.contains(&author)
                || self.allowed_authors.contains(&channel)
                || guild.is_some_and(|id| self.allowed_authors.contains(&id)))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Stored {
    version: u8,
    account_id: String,
    authors: Vec<String>,
    channels: Vec<String>,
    guilds: Vec<String>,
    allowed_authors: Vec<String>,
}

fn canonical_id(value: &str) -> Option<u64> {
    if !(17..=20).contains(&value.len()) { return None; }
    let id = value.parse::<u64>().ok()?;
    (id >= MIN_ID && id.to_string() == value).then_some(id)
}

fn valid_set(ids: &BTreeSet<u64>) -> bool {
    ids.len() <= MAX_IDS && ids.first().is_none_or(|&id| id >= MIN_ID)
}

fn ordered_ids(ids: &BTreeSet<u64>) -> Vec<String> {
    let mut ids: Vec<_> = ids.iter().map(u64::to_string).collect();
    ids.sort_unstable();
    ids
}

pub(crate) fn parse(text: &str) -> Option<BTreeSet<u64>> {
    if text.len() > MAX_INPUT_BYTES
        || !text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b',' | b' ' | b'\t' | b'\r' | b'\n'))
    {
        return None;
    }
    let mut ids = BTreeSet::new();
    let text = text.trim();
    if text.is_empty() { return Some(ids); }
    for (index, token) in text.split(',').enumerate() {
        if index >= MAX_IDS { return None; }
        ids.insert(canonical_id(token.trim())?);
    }
    Some(ids)
}

pub(crate) fn storage_key(owner: u64) -> Option<String> {
    (owner >= MIN_ID).then(|| format!("{KEY_PREFIX}:{owner}"))
}

fn read_ids(ids: Vec<String>) -> Option<BTreeSet<u64>> {
    if ids.len() > MAX_IDS { return None; }
    let mut parsed = BTreeSet::new();
    for id in ids {
        if !parsed.insert(canonical_id(&id)?) { return None; }
    }
    Some(parsed)
}

pub(crate) fn read(owner: u64, value: Option<&str>) -> Option<Exclusions> {
    if owner < MIN_ID { return None; }
    let Some(value) = value else { return Some(Exclusions::default()); };
    if value.len() > MAX_RECORD_BYTES { return None; }
    let stored: Stored = serde_json::from_str(value).ok()?;
    if stored.version != VERSION || canonical_id(&stored.account_id) != Some(owner) { return None; }
    Some(Exclusions {
        authors: read_ids(stored.authors)?,
        channels: read_ids(stored.channels)?,
        guilds: read_ids(stored.guilds)?,
        allowed_authors: read_ids(stored.allowed_authors)?,
    })
}

pub(crate) fn encode(owner: u64, lists: &Exclusions) -> Option<String> {
    if owner < MIN_ID || ![&lists.authors, &lists.channels, &lists.guilds, &lists.allowed_authors].into_iter().all(valid_set) {
        return None;
    }
    let value = serde_json::to_string(&Stored {
        version: VERSION,
        account_id: owner.to_string(),
        authors: ordered_ids(&lists.authors),
        channels: ordered_ids(&lists.channels),
        guilds: ordered_ids(&lists.guilds),
        allowed_authors: ordered_ids(&lists.allowed_authors),
    }).ok()?;
    (value.len() <= MAX_RECORD_BYTES).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const OWNER: u64 = 100_000_000_000_000_001;
    const CHANNEL: u64 = 100_000_000_000_000_002;
    const GUILD: u64 = 100_000_000_000_000_003;
    const AUTHOR: u64 = 100_000_000_000_000_004;
    const OTHER: u64 = 100_000_000_000_000_005;

    #[test]
    fn parses_only_comma_separated_discord_ids_and_normalizes_the_editor_text() {
        assert_eq!(parse(" \t\r\n"), Some(BTreeSet::new()));
        assert_eq!(parse(&format!("\n{OTHER},\t{AUTHOR}, {AUTHOR}\r\n")), Some(BTreeSet::from([AUTHOR, OTHER])));
        let mut lists = Exclusions::default();
        let small = 99_999_999_999_999_999;
        assert!(lists.replace(ListKind::Authors, BTreeSet::from([small, AUTHOR])));
        assert_eq!(lists.text(ListKind::Authors), format!("{AUTHOR}, {small}"));
        assert!(!lists.replace(ListKind::Authors, BTreeSet::from([1])));
        assert_eq!(lists.authors, BTreeSet::from([small, AUTHOR]));
        for invalid in [format!("{AUTHOR} {OTHER}"), format!(",{AUTHOR}"), format!("{AUTHOR},"),
            format!("{AUTHOR},,{OTHER}"), format!("{AUTHOR};{OTHER}"), format!("0{AUTHOR}"),
            format!("{AUTHOR}\u{a0}"), format!("+{AUTHOR}"), "<@100000000000000004>".to_owned(),
            "18446744073709551616".to_owned(), "1234567890123456".to_owned()]
        {
            assert_eq!(parse(&invalid), None, "{invalid:?}");
        }
    }

    #[test]
    fn applies_classic_caps_before_deduplication() {
        assert!(parse(&" ".repeat(MAX_INPUT_BYTES)).is_some());
        assert!(parse(&" ".repeat(MAX_INPUT_BYTES + 1)).is_none());
        let duplicate = AUTHOR.to_string();
        assert_eq!(parse(&vec![duplicate.as_str(); MAX_IDS].join(",")),
            Some(BTreeSet::from([AUTHOR])));
        assert!(parse(&vec![duplicate; MAX_IDS + 1].join(",")).is_none());

        let maximum = (u64::MAX - MAX_IDS as u64 + 1..=u64::MAX).collect::<BTreeSet<_>>();
        let lists = Exclusions { authors: maximum.clone(), channels: maximum.clone(),
            guilds: maximum.clone(), allowed_authors: maximum };
        let raw = encode(OWNER, &lists).unwrap();
        assert_eq!(read(OWNER, Some(&raw)), Some(lists));
    }

    #[test]
    fn keeps_profiles_account_bound_and_rejects_malformed_or_ambiguous_stored_records() {
        let lists = Exclusions {
            authors: BTreeSet::from([AUTHOR]), channels: BTreeSet::from([CHANNEL]), guilds: BTreeSet::from([GUILD]),
            allowed_authors: BTreeSet::from([OTHER]),
        };
        let encoded = encode(OWNER, &lists).unwrap();
        let raw: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(raw, json!({
            "version": VERSION, "accountId": OWNER.to_string(), "authors": [AUTHOR.to_string()],
            "channels": [CHANNEL.to_string()], "guilds": [GUILD.to_string()], "allowedAuthors": [OTHER.to_string()]
        }));
        assert_ne!(storage_key(OWNER), storage_key(OWNER + 1));
        assert!(storage_key(1).is_none());
        assert_eq!(read(OWNER, Some(&encoded)), Some(lists));
        assert_eq!(read(OWNER + 1, Some(&encoded)), None);
        assert_eq!(read(OWNER, None), Some(Exclusions::default()));
        assert_eq!(read(1, None), None);
        for bad in ["null", "[]", "", "{}", &(" ".repeat(MAX_RECORD_BYTES) + &encoded)] {
            assert_eq!(read(OWNER, Some(bad)), None);
        }

        let mut value = raw.clone();
        value.as_object_mut().unwrap().remove("allowedAuthors");
        assert_eq!(read(OWNER, Some(&value.to_string())), None);
        for authors in [json!([AUTHOR.to_string(), AUTHOR.to_string()]), json!([AUTHOR]),
            json!([format!("0{AUTHOR}")]), json!("100000000000000004"),
            json!(vec![AUTHOR.to_string(); MAX_IDS + 1])]
        {
            let mut value = raw.clone();
            value["authors"] = authors;
            assert_eq!(read(OWNER, Some(&value.to_string())), None);
        }
        let duplicate = encoded.replace("\"version\":1", "\"version\":1,\"version\":1");
        assert_eq!(read(OWNER, Some(&duplicate)), None);
    }

    #[test]
    fn author_exclusions_override_a_specific_author_room_or_server_allowlist() {
        let mut lists = Exclusions::default();
        assert!(lists.allows_author(AUTHOR, CHANNEL, Some(GUILD)));
        assert!(!lists.allows_author(1, CHANNEL, Some(GUILD)));
        assert!(lists.replace(ListKind::Channels, BTreeSet::from([CHANNEL])));
        assert!(lists.replace(ListKind::Guilds, BTreeSet::from([GUILD])));
        assert_eq!(lists.text(ListKind::Channels), CHANNEL.to_string());
        assert_eq!(lists.text(ListKind::Guilds), GUILD.to_string());

        assert!(lists.replace(ListKind::AllowedAuthors, BTreeSet::from([AUTHOR])));
        assert!(lists.allows_author(AUTHOR, CHANNEL, None));
        assert!(!lists.allows_author(OTHER, CHANNEL, Some(GUILD)));
        assert!(lists.replace(ListKind::AllowedAuthors, BTreeSet::from([CHANNEL])));
        assert!(lists.allows_author(OTHER, CHANNEL, None));
        assert!(!lists.allows_author(OTHER, CHANNEL + 1, Some(GUILD)));
        assert!(lists.replace(ListKind::AllowedAuthors, BTreeSet::from([GUILD])));
        assert!(lists.allows_author(OTHER, CHANNEL, Some(GUILD)));
        assert!(!lists.allows_author(OTHER, CHANNEL, None));
        assert!(lists.replace(ListKind::Authors, BTreeSet::from([AUTHOR])));
        assert!(!lists.allows_author(AUTHOR, CHANNEL, Some(GUILD)));
        assert_eq!(lists.text(ListKind::AllowedAuthors), GUILD.to_string());
    }
}
