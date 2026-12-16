/* SPDX-License-Identifier: GPL-3.0-or-later */

use serde::{Deserialize, Deserializer, Serialize, de};
use serde_json::value::RawValue;
use std::collections::BTreeSet;
use std::fmt;

use crate::excerpt::Excerpts;
use crate::journal::{Entry, GhostMention, Kind};
use crate::media::MediaMask;

const VERSION: u8 = 1;
const KEY_PREFIX: &str = "midnightcord.message-journal.native.v1";
const HOUR_MS: u64 = 3_600_000;
pub(crate) const RETENTIONS_MS: [u64; 3] = [HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS];
const MAX_ARCHIVE_BYTES: usize = 128 * 1024;
const MAX_ENTRIES: usize = 48;
pub(crate) const MIN_SNOWFLAKE: u64 = 10_000_000_000_000_000;
const MAX_TIMESTAMP: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct ScopeKey {
    pub(crate) owner: u64,
    pub(crate) channel: u64,
    pub(crate) guild: Option<u64>,
}

impl ScopeKey {
    fn valid(self) -> bool {
        self.owner >= MIN_SNOWFLAKE && self.channel >= MIN_SNOWFLAKE
            && self.guild.is_none_or(|id| id >= MIN_SNOWFLAKE)
    }
}

#[derive(Clone)]
pub(crate) struct Archive {
    pub(crate) saved_at: u64,
    pub(crate) expires_at: u64,
    pub(crate) entries: Vec<Entry>,
}

#[derive(Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum StoredRoom {
    Guild(String),
    Private,
}

#[derive(Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredScope {
    owner: String,
    channel: String,
    room: StoredRoom,
}

impl From<ScopeKey> for StoredScope {
    fn from(scope: ScopeKey) -> Self {
        Self {
            owner: scope.owner.to_string(),
            channel: scope.channel.to_string(),
            room: scope.guild.map_or(StoredRoom::Private, |id| StoredRoom::Guild(id.to_string())),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Header {
    version: u8,
    scope: StoredScope,
    saved_at: u64,
    expires_at: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    restored: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Document<Rows> {
    header: Header,
    entries: Rows,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum StoredKind {
    Edit,
    Delete,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredEntry {
    message: String,
    author: String,
    at: u64,
    kind: StoredKind,
    before: Option<String>,
    after: Option<String>,
    #[serde(default, rename = "hasLink", skip_serializing_if = "Option::is_none")]
    has_link: Option<bool>,
    #[serde(rename = "ghostPing", skip_serializing_if = "Option::is_none")]
    ghost_mention: Option<GhostMention>,
    #[serde(skip_serializing_if = "Option::is_none")]
    media: Option<MediaMask>,
}

struct BoundedEntries(Vec<StoredEntry>);

impl<'de> Deserialize<'de> for BoundedEntries {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;

        impl<'de> de::Visitor<'de> for Visitor {
            type Value = BoundedEntries;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(formatter, "an archive of at most {MAX_ENTRIES} entries")
            }

            fn visit_seq<A: de::SeqAccess<'de>>(self, mut sequence: A) -> Result<Self::Value, A::Error> {
                let mut entries = Vec::new();
                while entries.len() < MAX_ENTRIES {
                    let Some(entry) = sequence.next_element()? else { return Ok(BoundedEntries(entries)); };
                    entries.push(entry);
                }
                if sequence.next_element::<de::IgnoredAny>()?.is_some() {
                    return Err(de::Error::invalid_length(MAX_ENTRIES + 1, &self));
                }
                Ok(BoundedEntries(entries))
            }
        }

        deserializer.deserialize_seq(Visitor)
    }
}

pub(crate) fn storage_key(scope: ScopeKey) -> String {
    let room = scope.guild.map_or_else(|| "private".to_owned(), |id| id.to_string());
    format!("{KEY_PREFIX}:{}:{room}:{}", scope.owner, scope.channel)
}

fn owned_storage_key(owner: u64, key: &str) -> Option<ScopeKey> {
    let parts = key.strip_prefix(KEY_PREFIX)?.strip_prefix(':')?;
    let (owner_part, room) = parts.split_once(':')?;
    if canonical_id(owner_part)? != owner { return None; }
    let (room, channel) = room.split_once(':')?;
    let guild = if room == "private" { None } else { Some(canonical_id(room)?) };
    Some(ScopeKey { owner, guild, channel: canonical_id(channel)? })
}

fn time(timestamp: u64) -> bool { (1..=MAX_TIMESTAMP).contains(&timestamp) }

fn is_false(value: &bool) -> bool { !value }

fn valid_lifetime(duration: u64, restored: bool) -> bool {
    if restored { (1..=RETENTIONS_MS[2]).contains(&duration) } else { RETENTIONS_MS.contains(&duration) }
}

fn canonical_id(value: &str) -> Option<u64> {
    let id = value.parse::<u64>().ok()?;
    (id >= MIN_SNOWFLAKE && id.to_string() == value).then_some(id)
}

fn valid_entry(entry: &Entry, scope: ScopeKey, saved_at: u64, excerpts: &Excerpts) -> bool {
    entry.message >= MIN_SNOWFLAKE && entry.author >= MIN_SNOWFLAKE && time(entry.at) && entry.at <= saved_at
        && (entry.kind != Kind::Deleted || entry.after.is_none())
        && entry.ghost_mention.is_none_or(|mention| {
            entry.kind == Kind::Deleted && entry.author != scope.owner
                && (scope.guild.is_some() || mention == GhostMention::Direct)
        })
        && [&entry.before, &entry.after].into_iter().all(|text| {
            text.as_deref().is_none_or(|text| excerpts.prepare(text).as_deref() == Some(text))
        })
}

pub(crate) fn encode(scope: ScopeKey, entries: &[Entry], saved_at: u64, ttl_ms: u64, excerpts: &Excerpts) -> Option<String> {
    let expires_at = saved_at.checked_add(ttl_ms)?;
    encode_at(scope, entries, saved_at, expires_at, false, excerpts)
}

pub(crate) fn encode_restored(scope: ScopeKey, archive: &Archive, excerpts: &Excerpts) -> Option<String> {
    encode_revised(scope, archive, true, excerpts)
}

pub(crate) fn encode_revised(scope: ScopeKey, archive: &Archive, was_restored: bool, excerpts: &Excerpts) -> Option<String> {
    encode_at(scope, &archive.entries, archive.saved_at, archive.expires_at, was_restored, excerpts)
}

/// An empty result archive means the persisted copy can be deleted.
pub(crate) fn plan_erase(archive: &Archive, messages: &BTreeSet<u64>) -> Option<Archive> {
    if messages.is_empty() || messages.len() > MAX_ENTRIES || archive.entries.len() > MAX_ENTRIES
        || messages.iter().any(|id| *id < MIN_SNOWFLAKE || !archive.entries.iter().any(|entry| entry.message == *id))
    {
        return None;
    }
    let entries = archive.entries.iter().filter(|entry| !messages.contains(&entry.message)).cloned().collect();
    Some(Archive { saved_at: archive.saved_at, expires_at: archive.expires_at, entries })
}

fn encode_at(scope: ScopeKey, entries: &[Entry], saved_at: u64, expires_at: u64, restored: bool, excerpts: &Excerpts) -> Option<String> {
    if !scope.valid() || entries.len() > MAX_ENTRIES || !time(saved_at) || !time(expires_at)
        || !valid_lifetime(expires_at.checked_sub(saved_at)?, restored) {
        return None;
    }
    let mut stored = Vec::new();
    for entry in entries {
        let kind = match entry.kind {
            Kind::Followed => continue,
            Kind::Edited => StoredKind::Edit,
            Kind::Deleted => StoredKind::Delete,
        };
        if !valid_entry(entry, scope, saved_at, excerpts) { return None; }
        stored.push(StoredEntry {
            message: entry.message.to_string(),
            author: entry.author.to_string(),
            at: entry.at,
            kind,
            before: entry.before.clone(),
            after: entry.after.clone(),
            has_link: entry.has_link,
            ghost_mention: entry.ghost_mention,
            media: entry.media,
        });
    }
    if stored.is_empty() { return None; }
    let document = Document {
        header: Header { version: VERSION, scope: scope.into(), saved_at, expires_at, restored },
        entries: stored,
    };
    let value = serde_json::to_string(&document).ok()?;
    (value.len() <= MAX_ARCHIVE_BYTES).then_some(value)
}

fn read_header(scope: ScopeKey, value: &str) -> Option<Document<&RawValue>> {
    if !scope.valid() || value.len() > MAX_ARCHIVE_BYTES { return None; }
    let document: Document<&RawValue> = serde_json::from_str(value).ok()?;
    let header = &document.header;
    (header.version == VERSION && header.scope == StoredScope::from(scope)
        && time(header.saved_at) && time(header.expires_at)
        && valid_lifetime(header.expires_at.checked_sub(header.saved_at)?, header.restored)
        && document.entries.get().starts_with('[')).then_some(document)
}

pub(crate) fn expired(scope: ScopeKey, value: &str, now: u64) -> bool {
    time(now) && read_header(scope, value).is_some_and(|document| now >= document.header.expires_at)
}

/// Rechecks authorization before reading a payload and before each removal.
pub(crate) fn sweep_expired(
    owner: u64, at: u64, keys: impl IntoIterator<Item = String>,
    mut authorized: impl FnMut() -> bool,
    mut read: impl FnMut(&str) -> Option<String>,
    mut remove: impl FnMut(&str),
) -> Option<u64> {
    if !time(at) || !authorized() { return None; }
    let mut next = None::<u64>;
    for key in keys {
        let Some(scope) = owned_storage_key(owner, &key) else { continue; };
        if !authorized() { return None; }
        let Some(raw) = read(&key) else { continue; };
        let Some(document) = read_header(scope, &raw) else { continue; };
        let expiry = document.header.expires_at;
        let next_expiry = if at < expiry {
            expiry
        } else {
            if !authorized() { return None; }
            let unchanged = read(&key).as_deref() == Some(raw.as_str());
            if !authorized() { return None; }
            if unchanged {
                remove(&key);
                if !authorized() { return None; }
                if read(&key).is_none() { continue; }
            }
            // Retry a changed value or an unconfirmed local removal.
            at.saturating_add(5_000)
        };
        next = Some(next.map_or(next_expiry, |other| other.min(next_expiry)));
    }
    next
}

pub(crate) fn restored(scope: ScopeKey, value: &str) -> bool {
    read_header(scope, value).is_some_and(|document| document.header.restored)
}

pub(crate) fn has_local_provenance(scope: ScopeKey, value: &str) -> bool {
    read_header(scope, value).is_some_and(|document| !document.header.restored)
}

pub(crate) fn decode(scope: ScopeKey, value: &str, now: u64, excerpts: &Excerpts) -> Option<Archive> {
    let Document { header, entries } = read_header(scope, value)?;
    if now < header.saved_at || now >= header.expires_at { return None; }
    let BoundedEntries(stored) = serde_json::from_str(entries.get()).ok()?;
    if stored.is_empty() { return None; }

    let mut entries = Vec::with_capacity(stored.len());
    for stored in stored {
        let entry = Entry {
            message: canonical_id(&stored.message)?,
            author: canonical_id(&stored.author)?,
            at: stored.at,
            kind: match stored.kind {
                StoredKind::Edit => Kind::Edited,
                StoredKind::Delete => Kind::Deleted,
            },
            before: stored.before,
            after: stored.after,
            has_link: stored.has_link,
            ghost_mention: stored.ghost_mention,
            media: stored.media,
        };
        if !valid_entry(&entry, scope, header.saved_at, excerpts) { return None; }
        entries.push(entry);
    }
    Some(Archive { saved_at: header.saved_at, expires_at: header.expires_at, entries })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const OWNER: u64 = 100_000_000_000_000_001;
    const CHANNEL: u64 = 100_000_000_000_000_002;
    const GUILD: u64 = 100_000_000_000_000_003;
    const MESSAGE: u64 = 100_000_000_000_000_004;
    const AUTHOR: u64 = 100_000_000_000_000_005;
    const SAVED_AT: u64 = 1_798_000_000_000;
    const ROOM: ScopeKey = ScopeKey { owner: OWNER, channel: CHANNEL, guild: Some(GUILD) };
    const PRIVATE: ScopeKey = ScopeKey { guild: None, ..ROOM };

    fn entry(kind: Kind) -> Entry {
        Entry {
            message: MESSAGE,
            author: AUTHOR,
            at: SAVED_AT - 1,
            kind,
            before: Some("Avant · [lien masqué]".to_owned()),
            after: (kind == Kind::Edited).then(|| "Après · [spoiler masqué]".to_owned()),
            has_link: None,
            ghost_mention: None,
            media: None,
        }
    }

    #[test]
    fn restored_archive_preserves_an_earlier_expiration() {
        let excerpts = Excerpts::new().unwrap();
        let archive = Archive {
            saved_at: SAVED_AT,
            expires_at: SAVED_AT + 400,
            entries: vec![entry(Kind::Deleted)],
        };
        let encoded = encode_restored(ROOM, &archive, &excerpts).unwrap();
        assert!(restored(ROOM, &encoded));
        assert!(!restored(PRIVATE, &encoded));
        assert!(!has_local_provenance(ROOM, &encoded));
        assert!(!has_local_provenance(ROOM, "{}"));
        let local = encode(ROOM, &archive.entries, SAVED_AT, RETENTIONS_MS[0], &excerpts).unwrap();
        assert!(has_local_provenance(ROOM, &local));
        assert!(!has_local_provenance(PRIVATE, &local));
        assert_eq!(decode(ROOM, &encoded, archive.expires_at - 1, &excerpts).unwrap().expires_at, archive.expires_at);
        assert!(decode(ROOM, &encoded, archive.expires_at, &excerpts).is_none());
        assert!(decode(ROOM, &encoded.replace("\"restored\":true", "\"restored\":false"), SAVED_AT, &excerpts).is_none());
        assert!(encode_restored(ROOM, &Archive { expires_at: SAVED_AT + RETENTIONS_MS[2] + 1, ..archive }, &excerpts).is_none());
    }

    #[test]
    fn local_storage_keeps_only_the_link_fact_and_older_rows_stay_unknown() {
        let excerpts = Excerpts::new().unwrap();
        let rows = [
            Entry { has_link: Some(true), ..entry(Kind::Deleted) },
            Entry { message: MESSAGE + 1, has_link: Some(false), ..entry(Kind::Edited) },
            Entry { message: MESSAGE + 2, ..entry(Kind::Deleted) },
        ];
        let value = encode(ROOM, &rows, SAVED_AT, RETENTIONS_MS[0], &excerpts).unwrap();
        let mut document: Value = serde_json::from_str(&value).unwrap();
        assert_eq!(document["entries"][0]["hasLink"], true);
        assert_eq!(document["entries"][1]["hasLink"], false);
        assert!(document["entries"][2].get("hasLink").is_none());
        let decoded = decode(ROOM, &value, SAVED_AT, &excerpts).unwrap();
        assert!(decoded.entries == rows);
        document["entries"][0]["hasLink"] = json!("domain.invalid");
        assert!(decode(ROOM, &document.to_string(), SAVED_AT, &excerpts).is_none());
        assert!(decode(ROOM, &value, SAVED_AT + RETENTIONS_MS[0], &excerpts).is_none());
    }

    #[test]
    fn selective_erase_rejects_stale_ids_and_removes_every_history_row_of_each_selected_message() {
        let kept = Entry { message: MESSAGE + 1, ..entry(Kind::Deleted) };
        let archive = Archive {
            saved_at: SAVED_AT, expires_at: SAVED_AT + HOUR_MS,
            entries: vec![entry(Kind::Edited), kept.clone(), entry(Kind::Deleted)],
        };
        assert!(plan_erase(&archive, &BTreeSet::new()).is_none());
        assert!(plan_erase(&archive, &BTreeSet::from([MESSAGE, MESSAGE + 2])).is_none());
        assert!(plan_erase(&archive, &BTreeSet::from([0])).is_none());
        let partial = plan_erase(&archive, &BTreeSet::from([MESSAGE])).unwrap();
        assert!(partial.entries == [kept]);
        assert_eq!(partial.saved_at, archive.saved_at);
        assert_eq!(partial.expires_at, archive.expires_at);
        let empty = plan_erase(&archive, &BTreeSet::from([MESSAGE, MESSAGE + 1])).unwrap();
        assert!(empty.entries.is_empty());
        assert_eq!(archive.entries.len(), 3);
    }

    #[test]
    fn selective_erase_rewrites_the_remaining_rows_with_the_same_retention_and_restore_provenance() {
        let excerpts = Excerpts::new().unwrap();
        let entries = [entry(Kind::Edited), Entry { message: MESSAGE + 1, ..entry(Kind::Deleted) }];
        for (ttl, was_restored) in [(HOUR_MS, false), (HOUR_MS, true), (360, true)] {
            let original = Archive { saved_at: SAVED_AT, expires_at: SAVED_AT + ttl, entries: entries.to_vec() };
            let stored = encode_revised(PRIVATE, &original, was_restored, &excerpts).unwrap();
            let archive = decode(PRIVATE, &stored, SAVED_AT, &excerpts).unwrap();
            let revised = plan_erase(&archive, &BTreeSet::from([MESSAGE])).unwrap();
            let replacement = encode_revised(PRIVATE, &revised, restored(PRIVATE, &stored), &excerpts).unwrap();
            assert_eq!(restored(PRIVATE, &replacement), was_restored);
            let after = decode(PRIVATE, &replacement, original.expires_at - 1, &excerpts).unwrap();
            assert_eq!(after.saved_at, original.saved_at);
            assert_eq!(after.expires_at, original.expires_at);
            assert!(after.entries == entries[1..]);
            assert!(decode(PRIVATE, &replacement, original.expires_at, &excerpts).is_none());
        }
    }

    #[test]
    fn bounded_verified_media_and_known_empty_survive_local_storage_and_selective_erasure() {
        let excerpts = Excerpts::new().unwrap();
        let image = MediaMask::from_bits(MediaMask::ATTACHMENT | MediaMask::IMAGE);
        let empty = MediaMask::from_bits(0);
        let changed = Entry { media: image, ..entry(Kind::Edited) };
        let removed = Entry { message: MESSAGE + 1, media: empty, ..entry(Kind::Deleted) };
        let unknown = Entry { message: MESSAGE + 2, ..entry(Kind::Deleted) };
        let value = encode(ROOM, &[changed, removed, unknown], SAVED_AT, RETENTIONS_MS[0], &excerpts).unwrap();
        let mut document: Value = serde_json::from_str(&value).unwrap();
        assert_eq!(document["entries"][0]["media"], 3);
        assert_eq!(document["entries"][1]["media"], 0);
        assert!(document["entries"][2].get("media").is_none());
        let archive = decode(ROOM, &value, SAVED_AT, &excerpts).unwrap();
        assert_eq!(archive.entries.iter().map(|row| row.media).collect::<Vec<_>>(), [image, empty, None]);

        let erased = plan_erase(&archive, &[MESSAGE].into()).unwrap();
        let revised = encode_revised(ROOM, &erased, true, &excerpts).unwrap();
        let archive = decode(ROOM, &revised, SAVED_AT, &excerpts).unwrap();
        assert_eq!(archive.entries.iter().map(|row| row.media).collect::<Vec<_>>(), [empty, None]);

        for invalid in [json!(-1), json!(2), json!(4), json!(6), json!(16), json!(2.5), json!("3"), json!({})] {
            document["entries"][0]["media"] = invalid;
            assert!(decode(ROOM, &document.to_string(), SAVED_AT, &excerpts).is_none());
        }
        let duplicate = value.replace("\"media\":3", "\"media\":3,\"media\":0");
        assert!(decode(ROOM, &duplicate, SAVED_AT, &excerpts).is_none());
    }

    #[test]
    fn closed_deleted_mention_markers_survive_local_archive_and_selective_rewrite() {
        let excerpts = Excerpts::new().unwrap();
        let plain = Entry { message: MESSAGE + 1, ..entry(Kind::Deleted) };
        for (scope, mention, label) in [(ROOM, GhostMention::General, "general"), (PRIVATE, GhostMention::Direct, "direct")] {
            let marked = Entry { ghost_mention: Some(mention), ..entry(Kind::Deleted) };
            let original = Archive { saved_at: SAVED_AT, expires_at: SAVED_AT + 400, entries: vec![marked.clone(), plain.clone()] };
            let stored = encode_restored(scope, &original, &excerpts).unwrap();
            let value: Value = serde_json::from_str(&stored).unwrap();
            assert_eq!(value["entries"][0]["ghostPing"], label);
            assert!(!value["entries"][1].as_object().unwrap().contains_key("ghostPing"));

            let archive = decode(scope, &stored, SAVED_AT, &excerpts).unwrap();
            let revised = plan_erase(&archive, &BTreeSet::from([MESSAGE + 1])).unwrap();
            let rewritten = encode_revised(scope, &revised, restored(scope, &stored), &excerpts).unwrap();
            assert!(decode(scope, &rewritten, SAVED_AT, &excerpts).unwrap().entries == [marked]);
        }
    }

    #[test]
    fn local_archives_reject_markers_in_ineligible_rows() {
        let excerpts = Excerpts::new().unwrap();
        let edited = Entry { ghost_mention: Some(GhostMention::Direct), ..entry(Kind::Edited) };
        let own = Entry { author: OWNER, ghost_mention: Some(GhostMention::Direct), ..entry(Kind::Deleted) };
        let general = Entry { ghost_mention: Some(GhostMention::General), ..entry(Kind::Deleted) };
        assert!(encode(ROOM, &[edited], SAVED_AT, HOUR_MS, &excerpts).is_none());
        assert!(encode(ROOM, &[own], SAVED_AT, HOUR_MS, &excerpts).is_none());
        assert!(encode(PRIVATE, &[general.clone()], SAVED_AT, HOUR_MS, &excerpts).is_none());
        let encoded = encode(ROOM, &[general], SAVED_AT, HOUR_MS, &excerpts).unwrap();
        assert!(decode(ROOM, &encoded.replace("\"general\"", "\"other\""), SAVED_AT, &excerpts).is_none());
        let unmarked = encoded.replace(",\"ghostPing\":\"general\"", "");
        assert_eq!(decode(ROOM, &unmarked, SAVED_AT, &excerpts).unwrap().entries[0].ghost_mention, None);
    }

    #[test]
    fn keeps_only_changes_in_the_exact_account_room_and_preserves_safe_excerpts() {
        let excerpts = Excerpts::new().unwrap();
        let input = [entry(Kind::Deleted), entry(Kind::Followed), entry(Kind::Edited)];
        for scope in [ROOM, PRIVATE] {
            let value = encode(scope, &input, SAVED_AT, HOUR_MS, &excerpts).unwrap();
            let archived = decode(scope, &value, SAVED_AT, &excerpts).unwrap();
            assert_eq!(archived.saved_at, SAVED_AT);
            assert_eq!(archived.expires_at, SAVED_AT + HOUR_MS);
            assert_eq!(archived.entries.len(), 2);
            let edited = &archived.entries[1];
            assert!(edited.kind == Kind::Edited);
            assert_eq!((edited.message, edited.author, edited.at), (MESSAGE, AUTHOR, SAVED_AT - 1));
            assert_eq!(edited.before, input[2].before);
            assert_eq!(edited.after, input[2].after);
            assert!(archived.entries[0].kind == Kind::Deleted);
            assert_eq!(archived.entries[0].after, None);
            for other in [ScopeKey { owner: OWNER + 1, ..scope }, ScopeKey { channel: CHANNEL + 1, ..scope },
                ScopeKey { guild: if scope.guild.is_none() { Some(GUILD) } else { None }, ..scope }]
            {
                assert_ne!(storage_key(other), storage_key(scope));
                assert!(decode(other, &value, SAVED_AT, &excerpts).is_none());
                assert!(!expired(other, &value, SAVED_AT + HOUR_MS));
            }
        }
    }

    #[test]
    fn sweeps_expired_room_and_private_copies_without_reading_foreign_malformed_or_other_settings_keys() {
        let excerpts = Excerpts::new().unwrap();
        let another = ScopeKey { channel: CHANNEL + 10, ..ROOM };
        let foreign = ScopeKey { owner: OWNER + 1, ..ROOM };
        let (room, private, later) = (storage_key(ROOM), storage_key(PRIVATE), storage_key(another));
        let bad_key = format!("{KEY_PREFIX}:0{OWNER}:{GUILD}:{CHANNEL}");
        let records = std::cell::RefCell::new(std::collections::BTreeMap::from([
            (room.clone(), encode(ROOM, &[entry(Kind::Deleted)], SAVED_AT, HOUR_MS, &excerpts).unwrap()),
            (private.clone(), encode(PRIVATE, &[entry(Kind::Deleted)], SAVED_AT, HOUR_MS, &excerpts).unwrap()),
            (later.clone(), encode(another, &[entry(Kind::Deleted)], SAVED_AT, HOUR_MS * 6, &excerpts).unwrap()),
        ]));
        let mut read_keys = Vec::new();
        let mut removed = Vec::new();
        let keys = [storage_key(foreign), bad_key, room.clone(), "settings".to_owned(), private.clone(), later.clone()];
        let next = sweep_expired(OWNER, SAVED_AT + HOUR_MS, keys, || true, |key| {
            read_keys.push(key.to_owned());
            records.borrow().get(key).cloned()
        }, |key| {
            records.borrow_mut().remove(key);
            removed.push(key.to_owned());
        });
        assert_eq!(removed, [room.clone(), private.clone()]);
        assert_eq!(read_keys, [room.clone(), room.clone(), room, private.clone(), private.clone(), private, later]);
        assert_eq!(next, Some(SAVED_AT + HOUR_MS * 6));
    }

    #[test]
    fn sweep_rechecks_owner_and_value_and_preserves_a_moved_or_replaced_copy() {
        let excerpts = Excerpts::new().unwrap();
        let key = storage_key(ROOM);
        let expired_raw = encode(ROOM, &[entry(Kind::Deleted)], SAVED_AT, HOUR_MS, &excerpts).unwrap();
        let replaced = encode(ROOM, &[entry(Kind::Deleted)], SAVED_AT + HOUR_MS, HOUR_MS, &excerpts).unwrap();
        let at = SAVED_AT + HOUR_MS;
        let reads = std::cell::Cell::new(0);
        let mut removed = 0;
        let next = sweep_expired(OWNER, at, [key.clone()], || reads.get() < 2, |_| {
            reads.set(reads.get() + 1);
            Some(expired_raw.clone())
        }, |_| removed += 1);
        assert!(next.is_none());
        assert_eq!(removed, 0);
        reads.set(0);
        let next = sweep_expired(OWNER, at, [key.clone()], || true, |_| {
            reads.set(reads.get() + 1);
            Some(if reads.get() == 1 { expired_raw.clone() } else { replaced.clone() })
        }, |_| removed += 1);
        assert_eq!(next, Some(at + 5_000));
        assert_eq!(removed, 0);
        let wrong_scope = sweep_expired(OWNER, at, [storage_key(PRIVATE)], || true,
            |_| Some(expired_raw.clone()), |_| removed += 1);
        assert_eq!(wrong_scope, None);
        let missing_owner = sweep_expired(OWNER, at, [key], || false,
            |_| panic!("archive read without an owner"), |_| removed += 1);
        assert_eq!(missing_owner, None);
        assert_eq!(removed, 0);
    }

    #[test]
    fn sweep_retries_a_removal_that_does_not_disappear_from_native_storage() {
        let excerpts = Excerpts::new().unwrap();
        let raw = encode(ROOM, &[entry(Kind::Deleted)], SAVED_AT, HOUR_MS, &excerpts).unwrap();
        let at = SAVED_AT + HOUR_MS;
        let mut removed = 0;
        let next = sweep_expired(OWNER, at, [storage_key(ROOM)], || true,
            |_| Some(raw.clone()), |_| removed += 1);
        assert_eq!(removed, 1);
        assert_eq!(next, Some(at + 5_000));
    }

    #[test]
    fn honors_only_the_available_retention_choices_and_checks_expiry_before_reading_rows() {
        let excerpts = Excerpts::new().unwrap();
        let input = [entry(Kind::Edited)];
        for ttl in RETENTIONS_MS {
            let value = encode(ROOM, &input, SAVED_AT, ttl, &excerpts).unwrap();
            assert!(decode(ROOM, &value, SAVED_AT - 1, &excerpts).is_none());
            assert!(decode(ROOM, &value, SAVED_AT + ttl - 1, &excerpts).is_some());
            assert!(decode(ROOM, &value, SAVED_AT + ttl, &excerpts).is_none());
            assert!(!expired(ROOM, &value, SAVED_AT + ttl - 1));
            assert!(expired(ROOM, &value, SAVED_AT + ttl));
            let mut document: Value = serde_json::from_str(&value).unwrap();
            document["entries"] = json!([{"unreadable": true}]);
            assert!(expired(ROOM, &document.to_string(), SAVED_AT + ttl));
            assert!(decode(ROOM, &document.to_string(), SAVED_AT, &excerpts).is_none());
            document["entries"] = json!("not an array");
            assert!(!expired(ROOM, &document.to_string(), SAVED_AT + ttl));
        }
        for invalid in [0, HOUR_MS + 1, 25 * HOUR_MS, u64::MAX] {
            assert!(encode(ROOM, &input, SAVED_AT, invalid, &excerpts).is_none());
        }
        assert!(encode(ROOM, &input, MAX_TIMESTAMP, HOUR_MS, &excerpts).is_none());
        assert!(encode(ROOM, &[entry(Kind::Followed)], SAVED_AT, HOUR_MS, &excerpts).is_none());
    }

    #[test]
    fn rejects_unsanitized_text_and_wrongly_shaped_or_oversized_entries() {
        let excerpts = Excerpts::new().unwrap();
        let valid = entry(Kind::Edited);
        let value = encode(ROOM, &[valid.clone()], SAVED_AT, HOUR_MS, &excerpts).unwrap();
        let document: Value = serde_json::from_str(&value).unwrap();
        for text in ["https://example.invalid/path", "Phrase ||privée||", "mot\nligne",
            "client_secret=synthetic-012345-xyz"]
        {
            let invalid = Entry { before: Some(text.to_owned()), ..valid.clone() };
            assert!(encode(ROOM, &[invalid], SAVED_AT, HOUR_MS, &excerpts).is_none());
            let mut corrupted = document.clone();
            corrupted["entries"][0]["before"] = json!(text);
            assert!(decode(ROOM, &corrupted.to_string(), SAVED_AT, &excerpts).is_none());
        }
        let mut corrupted = document.clone();
        corrupted["entries"][0]["author"] = json!(format!("0{AUTHOR}"));
        assert!(decode(ROOM, &corrupted.to_string(), SAVED_AT, &excerpts).is_none());
        corrupted["entries"][0]["author"] = json!(AUTHOR);
        assert!(decode(ROOM, &corrupted.to_string(), SAVED_AT, &excerpts).is_none());
        corrupted["entries"][0]["author"] = json!(AUTHOR.to_string());
        corrupted["entries"][0]["at"] = json!(SAVED_AT + 1);
        assert!(decode(ROOM, &corrupted.to_string(), SAVED_AT, &excerpts).is_none());
        corrupted["entries"][0]["at"] = json!(SAVED_AT);
        corrupted["entries"][0]["kind"] = json!("delete");
        assert!(decode(ROOM, &corrupted.to_string(), SAVED_AT, &excerpts).is_none());

        corrupted["entries"] = json!(vec![document["entries"][0].clone(); MAX_ENTRIES + 1]);
        assert!(decode(ROOM, &corrupted.to_string(), SAVED_AT, &excerpts).is_none());
        assert!(encode(ROOM, &vec![valid; MAX_ENTRIES + 1], SAVED_AT, HOUR_MS, &excerpts).is_none());
        let oversized = " ".repeat(MAX_ARCHIVE_BYTES) + &value;
        assert!(decode(ROOM, &oversized, SAVED_AT, &excerpts).is_none());
        assert!(!expired(ROOM, &oversized, SAVED_AT + HOUR_MS));
    }

    #[test]
    fn malformed_or_ambiguous_headers_never_authorize_purge() {
        let excerpts = Excerpts::new().unwrap();
        let value = encode(PRIVATE, &[entry(Kind::Deleted)], SAVED_AT, HOUR_MS, &excerpts).unwrap();
        let document: Value = serde_json::from_str(&value).unwrap();
        for changed in [json!({"guild": "private"}), json!({"private": {"guild": GUILD.to_string()}}),
            json!(null), json!(GUILD)]
        {
            let mut corrupted = document.clone();
            corrupted["header"]["scope"]["room"] = changed;
            assert!(!expired(PRIVATE, &corrupted.to_string(), SAVED_AT + HOUR_MS));
        }
        let duplicate = value.replace("\"version\":1", "\"version\":1,\"version\":1");
        assert!(!expired(PRIVATE, &duplicate, SAVED_AT + HOUR_MS));
        let mut corrupted = document;
        corrupted["header"]["scope"]["owner"] = json!(format!("0{OWNER}"));
        assert!(!expired(PRIVATE, &corrupted.to_string(), SAVED_AT + HOUR_MS));
    }
}
