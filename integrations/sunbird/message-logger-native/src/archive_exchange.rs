/* SPDX-License-Identifier: GPL-3.0-or-later */

use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize, de};
use serde_json::value::RawValue;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

use crate::archive::{self, Archive, RETENTIONS_MS, ScopeKey};
use crate::excerpt::Excerpts;
use crate::journal::{Entry, GhostMention, Kind};
use crate::media::MediaMask;

const FORMAT: &str = "midnightcord.sunbird.message-journal";
const VERSION: u8 = 1;
const MAX_ROWS: usize = 48;
pub(crate) const MAX_EXCHANGE_BYTES: usize = 128 * 1024 + 1024;
const MAX_SOURCE_UNITS: usize = 4_000;
const MAX_TIME: u64 = 8_640_000_000_000_000;
const MIN_ID: u64 = 10_000_000_000_000_000;
const REDACTED: &str = "[texte sensible masqué]";
const UNAVAILABLE: &str = "[extrait indisponible]";

#[derive(Deserialize, PartialEq, Eq, Serialize)]
#[serde(untagged)]
enum GuildId {
    Guild(String),
    Private(()),
}

#[derive(Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WireScope {
    account_id: String,
    channel_id: String,
    guild_id: GuildId,
}

impl WireScope {
    fn new(scope: ScopeKey) -> Option<Self> {
        if scope.owner < MIN_ID || scope.channel < MIN_ID || scope.guild.is_some_and(|id| id < MIN_ID) {
            return None;
        }
        Some(Self {
            account_id: scope.owner.to_string(),
            channel_id: scope.channel.to_string(),
            guild_id: scope.guild.map_or(GuildId::Private(()), |id| GuildId::Guild(id.to_string())),
        })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Envelope<Rows> {
    format: String,
    version: u8,
    scope: WireScope,
    saved_at: u64,
    expires_at: u64,
    #[serde(default, deserialize_with = "present_true", skip_serializing_if = "is_false")]
    restored: bool,
    entries: Rows,
}

fn is_false(value: &bool) -> bool { !value }

fn present_true<'de, D: Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    if bool::deserialize(deserializer)? { Ok(true) }
    else { Err(de::Error::custom("the restored flag must be true when present")) }
}

fn present_text<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum WireKind { Edit, Delete }

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ImportedRow<'a> {
    message_id: String,
    author_id: String,
    timestamp: u64,
    kind: WireKind,
    before: String,
    #[serde(default, deserialize_with = "present_text")]
    after: Option<String>,
    // Portable inputs cannot attest media or ghost-mention metadata. Accept
    // the corresponding fields for compatibility and discard them on import.
    #[serde(default, borrow, rename = "ghostPing")]
    _ghost_ping: Option<&'a RawValue>,
    #[serde(default, borrow, rename = "media")]
    _media: Option<&'a RawValue>,
    #[serde(default, borrow, rename = "attachments")]
    _attachments: Option<&'a RawValue>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportedRow<'a> {
    message_id: String,
    author_id: String,
    timestamp: u64,
    kind: WireKind,
    before: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    after: Option<&'a str>,
    #[serde(rename = "ghostPing", skip_serializing_if = "Option::is_none")]
    ghost_mention: Option<GhostMention>,
    #[serde(skip_serializing_if = "Option::is_none")]
    media: Option<MediaMask>,
}

struct TextChecks {
    invisible: Regex,
    links: Regex,
}

impl TextChecks {
    fn get() -> Option<&'static Self> {
        static CHECKS: OnceLock<Option<TextChecks>> = OnceLock::new();
        CHECKS.get_or_init(|| Some(Self {
            invisible: Regex::new(r"[\p{Cf}\p{Cc}]").ok()?,
            links: Regex::new(r"(?i)\b[a-z][a-z0-9+.-]*:\S|//\S|[\p{L}\p{M}\p{N}-][.\u{3002}\u{ff61}][\p{L}\p{M}\p{N}-]{2}|\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b|\[[a-f0-9]*:[a-f0-9:.]+\]").ok()?,
        })).as_ref()
    }

    fn excerpt(&self, value: &str, excerpts: &Excerpts) -> Option<String> {
        if matches!(value, REDACTED | UNAVAILABLE) { return None; }
        let normalized: String = value.nfkc().collect();
        let inspection = self.invisible.replace_all(&normalized, "");
        if inspection.contains("||") || self.links.is_match(&inspection)
            || inspection.split(|ch: char| !ch.is_ascii_digit()).any(|digits| (17..=20).contains(&digits.len()))
            || excerpts.prepare(&inspection).is_none() {
            return None;
        }
        // Excerpts already strips the embedding and isolate controls. The JS
        // importer also removes the three directional marks supported here.
        let visible = value.replace(['\u{061c}', '\u{200e}', '\u{200f}'], "");
        excerpts.prepare(&visible)
    }
}

fn canonical_id(value: &str) -> Option<u64> {
    let id = value.parse::<u64>().ok()?;
    (id >= MIN_ID && id.to_string() == value).then_some(id)
}

fn retention(saved_at: u64, expires_at: u64, now: u64) -> Option<u64> {
    let ttl = expires_at.checked_sub(saved_at)?;
    (0 < saved_at && saved_at <= now && now < expires_at && expires_at <= MAX_TIME
        && (1..=RETENTIONS_MS[2]).contains(&ttl)).then_some(ttl)
}

fn valid_row(entry: &Entry, saved_at: u64) -> bool {
    entry.message >= MIN_ID && entry.author >= MIN_ID && 0 < entry.at && entry.at <= saved_at
        && entry.kind != Kind::Followed && (entry.kind != Kind::Deleted || entry.after.is_none())
        && (entry.kind == Kind::Deleted || entry.ghost_mention.is_none())
}

pub(crate) fn export(scope: ScopeKey, archive: &Archive, now: u64, excerpts: &Excerpts) -> Option<String> {
    let wire_scope = WireScope::new(scope)?;
    let ttl = retention(archive.saved_at, archive.expires_at, now)?;
    let checks = TextChecks::get()?;
    if !(1..=MAX_ROWS).contains(&archive.entries.len()) { return None; }
    let exact = |text: &str| checks.excerpt(text, excerpts).as_deref() == Some(text);
    let mut entries = Vec::with_capacity(archive.entries.len());
    let mut authors = BTreeMap::new();
    for row in &archive.entries {
        if !valid_row(row, archive.saved_at) || !record_author(&mut authors, row) { return None; }
        if row.ghost_mention.is_some_and(|mention| {
            row.author == scope.owner || (scope.guild.is_none() && mention == GhostMention::General)
        }) {
            return None;
        }
        let (kind, after) = match row.kind {
            Kind::Edited => (WireKind::Edit, Some(row.after.as_deref().filter(|text| exact(text)).unwrap_or(UNAVAILABLE))),
            Kind::Deleted => (WireKind::Delete, None),
            Kind::Followed => return None,
        };
        entries.push(ExportedRow {
            message_id: row.message.to_string(),
            author_id: row.author.to_string(),
            timestamp: row.at,
            kind,
            before: row.before.as_deref().filter(|text| exact(text)).unwrap_or(UNAVAILABLE),
            after,
            ghost_mention: row.ghost_mention,
            media: row.media,
        });
    }
    let wire = Envelope {
        format: FORMAT.to_owned(), version: VERSION, scope: wire_scope,
        saved_at: archive.saved_at, expires_at: archive.expires_at,
        restored: !RETENTIONS_MS.contains(&ttl), entries,
    };
    let text = serde_json::to_string(&wire).ok()?;
    (text.len() <= MAX_EXCHANGE_BYTES).then_some(text)
}

pub(crate) fn import(scope: ScopeKey, bytes: &[u8], now: u64, excerpts: &Excerpts) -> Option<Archive> {
    if bytes.is_empty() || bytes.len() > MAX_EXCHANGE_BYTES { return None; }
    let text = std::str::from_utf8(bytes).ok()?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let checks = TextChecks::get()?;
    if let Some(mut native) = archive::decode(scope, text, now, excerpts) {
        retention(native.saved_at, native.expires_at, now)?;
        let mut authors = BTreeMap::new();
        for row in &mut native.entries {
            if !record_author(&mut authors, row) { return None; }
            row.before = row.before.as_deref().and_then(|value| checks.excerpt(value, excerpts));
            row.after = row.after.as_deref().and_then(|value| checks.excerpt(value, excerpts));
            row.has_link = None;
            row.ghost_mention = None;
            row.media = None;
        }
        native.entries.sort_by_key(|row| std::cmp::Reverse(row.at));
        return Some(native);
    }
    let scope = WireScope::new(scope)?;
    let wire: Envelope<&RawValue> = serde_json::from_str(text).ok()?;
    let ttl = retention(wire.saved_at, wire.expires_at, now)?;
    if wire.version != VERSION || wire.format != FORMAT || wire.scope != scope
        || (!wire.restored && !RETENTIONS_MS.contains(&ttl)) {
        return None;
    }

    let source: Vec<ImportedRow<'_>> = serde_json::from_str(wire.entries.get()).ok()?;
    if !(1..=MAX_ROWS).contains(&source.len()) { return None; }
    let mut entries = Vec::with_capacity(source.len());
    let mut authors = BTreeMap::new();
    for row in source {
        if row.before.encode_utf16().take(MAX_SOURCE_UNITS + 1).count() > MAX_SOURCE_UNITS
            || row.after.as_deref().is_some_and(|text| text.encode_utf16().take(MAX_SOURCE_UNITS + 1).count() > MAX_SOURCE_UNITS)
        {
            return None;
        }
        let kind = match (row.kind, row.after.is_some()) {
            (WireKind::Edit, true) => Kind::Edited,
            (WireKind::Delete, false) => Kind::Deleted,
            _ => return None,
        };
        let entry = Entry {
            message: canonical_id(&row.message_id)?,
            author: canonical_id(&row.author_id)?,
            at: row.timestamp,
            kind,
            before: checks.excerpt(&row.before, excerpts),
            after: row.after.as_deref().and_then(|value| checks.excerpt(value, excerpts)),
            has_link: None,
            ghost_mention: None,
            media: None,
        };
        if !valid_row(&entry, wire.saved_at) || !record_author(&mut authors, &entry) { return None; }
        entries.push(entry);
    }
    entries.sort_by_key(|row| std::cmp::Reverse(row.at));
    Some(Archive { saved_at: wire.saved_at, expires_at: wire.expires_at, entries })
}

fn record_author(authors: &mut BTreeMap<u64, u64>, row: &Entry) -> bool {
    *authors.entry(row.message).or_insert(row.author) == row.author
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MergeError { Invalid, Limit, Conflict }

/// Both archives must have been validated against the same ScopeKey.
pub(crate) fn merge(existing: &Archive, incoming: &Archive, now: u64) -> Result<Option<Archive>, MergeError> {
    let mut authors = BTreeMap::new();
    let mut seen = BTreeSet::new();
    let mut entries = Vec::new();
    let mut added = false;
    for (archive, is_incoming) in [(existing, false), (incoming, true)] {
        if !(1..=MAX_ROWS).contains(&archive.entries.len()) || retention(archive.saved_at, archive.expires_at, now).is_none() {
            return Err(MergeError::Invalid);
        }
        for row in &archive.entries {
            if !valid_row(row, archive.saved_at) { return Err(MergeError::Invalid); }
            if !record_author(&mut authors, row) { return Err(MergeError::Conflict); }
            if seen.insert((row.message, row.at, row.kind == Kind::Deleted)) {
                if entries.len() == MAX_ROWS { return Err(MergeError::Limit); }
                entries.push(row.clone());
                added |= is_incoming;
            }
        }
    }
    if !added { return Ok(None); }
    entries.sort_by_key(|row| std::cmp::Reverse(row.at));
    Ok(Some(Archive {
        saved_at: existing.saved_at.max(incoming.saved_at),
        expires_at: existing.expires_at.min(incoming.expires_at),
        entries,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const OWNER: u64 = 100_000_000_000_000_001;
    const CHANNEL: u64 = 100_000_000_000_000_002;
    const GUILD: u64 = 100_000_000_000_000_003;
    const AUTHOR: u64 = 100_000_000_000_000_004;
    const MESSAGE: u64 = 100_000_000_000_000_005;
    const SAVED: u64 = 1_798_000_000_000;
    const ROOM: ScopeKey = ScopeKey { owner: OWNER, channel: CHANNEL, guild: Some(GUILD) };
    const PRIVATE: ScopeKey = ScopeKey { guild: None, ..ROOM };

    fn edited() -> Entry {
        Entry {
            message: MESSAGE, author: AUTHOR, at: SAVED - 1, kind: Kind::Edited,
            before: Some("Avant · Café".to_owned()), after: Some("Après".to_owned()),
            has_link: None,
            ghost_mention: None,
            media: None,
        }
    }

    fn deleted() -> Entry {
        Entry { message: MESSAGE + 1, kind: Kind::Deleted, before: Some("Ancien message".to_owned()), after: None, ..edited() }
    }

    fn journal(entries: Vec<Entry>) -> Archive {
        Archive { saved_at: SAVED, expires_at: SAVED + RETENTIONS_MS[0], entries }
    }

    fn restore(scope: ScopeKey, value: &Value, excerpts: &Excerpts) -> Option<Archive> {
        import(scope, value.to_string().as_bytes(), SAVED, excerpts)
    }

    #[test]
    fn exported_journals_use_the_existing_js_schema_for_public_and_private_rooms() {
        let excerpts = Excerpts::new().unwrap();
        let archive = journal(vec![edited(), deleted()]);
        for scope in [ROOM, PRIVATE] {
            let value = export(scope, &archive, SAVED, &excerpts).unwrap();
            let root: Value = serde_json::from_str(&value).unwrap();
            assert_eq!(root["format"], FORMAT);
            assert_eq!(root["version"], VERSION);
            assert_eq!(root["scope"], json!({ "accountId": OWNER.to_string(), "channelId": CHANNEL.to_string(),
                "guildId": scope.guild.map(|id| id.to_string()) }));
            assert_eq!(root["entries"][0], json!({
                "kind": "edit", "authorId": AUTHOR.to_string(), "messageId": MESSAGE.to_string(),
                "timestamp": SAVED - 1, "before": "Avant · Café", "after": "Après"
            }));
            assert!(!root["entries"][1].as_object().unwrap().contains_key("after"));
            assert!(!root.as_object().unwrap().contains_key("restored"));
            let restored = import(scope, value.as_bytes(), SAVED, &excerpts).unwrap();
            assert_eq!(restored.saved_at, SAVED);
            assert_eq!(restored.expires_at, archive.expires_at);
            assert!(restored.entries == archive.entries);
        }
        let incomplete = journal(vec![Entry {
            before: Some("Consulte exemple.invalid".to_owned()),
            after: None,
            ..edited()
        }]);
        let value = export(ROOM, &incomplete, SAVED, &excerpts).unwrap();
        assert!(!value.contains("exemple.invalid"));
        let restored = import(ROOM, value.as_bytes(), SAVED, &excerpts).unwrap();
        assert_eq!(restored.entries.len(), 1);
        assert!(restored.entries[0].before.is_none() && restored.entries[0].after.is_none());
    }

    #[test]
    fn imports_shortened_expiry_without_extending_a_copy_or_assuming_the_scope() {
        let excerpts = Excerpts::new().unwrap();
        let expires_at = SAVED + 250;
        let shortened = Archive { expires_at, ..journal(vec![edited()]) };
        let value = export(PRIVATE, &shortened, SAVED, &excerpts).unwrap();
        let mut root: Value = serde_json::from_str(&value).unwrap();
        assert_eq!(root["restored"], true);
        assert_eq!(root["expiresAt"], expires_at);
        let restored = import(PRIVATE, value.as_bytes(), expires_at - 1, &excerpts).unwrap();
        assert_eq!(restored.expires_at, expires_at);
        assert!(import(PRIVATE, value.as_bytes(), expires_at, &excerpts).is_none());
        assert!(import(ROOM, value.as_bytes(), SAVED, &excerpts).is_none());
        assert!(import(ScopeKey { owner: OWNER + 1, ..PRIVATE }, value.as_bytes(), SAVED, &excerpts).is_none());
        assert!(import(ScopeKey { channel: CHANNEL + 1, ..PRIVATE }, value.as_bytes(), SAVED, &excerpts).is_none());
        root["scope"].as_object_mut().unwrap().remove("guildId");
        assert!(restore(PRIVATE, &root, &excerpts).is_none());
        root["scope"]["guildId"] = Value::Null;
        root["restored"] = json!(false);
        assert!(restore(PRIVATE, &root, &excerpts).is_none());
        root.as_object_mut().unwrap().remove("restored");
        assert!(restore(PRIVATE, &root, &excerpts).is_none());
    }

    #[test]
    fn portable_input_discards_unsafe_excerpts_but_retains_a_verified_author() {
        let excerpts = Excerpts::new().unwrap();
        let value = export(ROOM, &journal(vec![edited()]), SAVED, &excerpts).unwrap();
        let mut root: Value = serde_json::from_str(&value).unwrap();
        for unsafe_value in ["https://exemple.invalid/privé".to_owned(), "exemple.invalid".to_owned(),
            "https\u{200b}：／／exemple.invalid".to_owned(), "||privé||".to_owned(),
            REDACTED.to_owned(), format!("Salut <@{AUTHOR}>"), format!("raw{AUTHOR}id"),
            "client_secret=synthetic-012345-xyz".to_owned()]
        {
            root["entries"][0]["before"] = json!(unsafe_value);
            root["entries"][0]["attachments"] = json!([{ "name": "local.txt", "url": "https://exemple.invalid/" }]);
            let restored = restore(ROOM, &root, &excerpts).unwrap();
            assert_eq!(restored.entries[0].before, None);
            assert_eq!(restored.entries[0].after.as_deref(), Some("Après"));
            assert_eq!(restored.entries[0].author, AUTHOR);
        }
        root["entries"][0]["before"] = json!("Équipe\u{200e} visible");
        assert_eq!(restore(ROOM, &root, &excerpts).unwrap().entries[0].before.as_deref(), Some("Équipe visible"));

        let native_row = Entry { before: Some("Consulte exemple.invalid".to_owned()), ..edited() };
        let native = archive::encode(ROOM, &[native_row], SAVED, RETENTIONS_MS[0], &excerpts).unwrap();
        let restored = import(ROOM, native.as_bytes(), SAVED, &excerpts).unwrap();
        assert_eq!(restored.entries[0].before, None);
        assert_eq!(restored.entries[0].author, AUTHOR);
    }

    #[test]
    fn malformed_imports_never_supply_missing_authors_or_overflow_the_room_limit() {
        let excerpts = Excerpts::new().unwrap();
        let value = export(ROOM, &journal(vec![edited(), deleted()]), SAVED, &excerpts).unwrap();
        let original: Value = serde_json::from_str(&value).unwrap();
        let mut root = original.clone();
        root["entries"][0].as_object_mut().unwrap().remove("authorId");
        assert!(restore(ROOM, &root, &excerpts).is_none());
        for author in [json!(AUTHOR), json!(format!("0{AUTHOR}")), json!(format!("+{AUTHOR}")), Value::Null] {
            root["entries"][0]["authorId"] = author;
            assert!(restore(ROOM, &root, &excerpts).is_none());
        }
        root = original.clone();
        root["entries"][0]["imported"] = json!(true);
        assert!(restore(ROOM, &root, &excerpts).is_none());
        root = original.clone();
        root["entries"][1]["after"] = Value::Null;
        assert!(restore(ROOM, &root, &excerpts).is_none());
        root = original.clone();
        root["entries"][0]["before"] = json!("x".repeat(MAX_SOURCE_UNITS + 1));
        assert!(restore(ROOM, &root, &excerpts).is_none());
        root["entries"] = json!(vec![original["entries"][0].clone(); MAX_ROWS + 1]);
        assert!(restore(ROOM, &root, &excerpts).is_none());
        assert!(import(ROOM, &vec![b' '; MAX_EXCHANGE_BYTES + 1], SAVED, &excerpts).is_none());
        let duplicate = value.replace("\"version\":1", "\"version\":1,\"version\":1");
        assert!(import(ROOM, duplicate.as_bytes(), SAVED, &excerpts).is_none());
        assert!(import(ROOM, b"{\"messages\":[]}", SAVED, &excerpts).is_none());
    }

    #[test]
    fn a_merge_deduplicates_edits_and_never_extends_retention_or_overwrites_authors() {
        let original = journal(vec![edited()]);
        let duplicate = Entry { before: Some("Autre version reçue".to_owned()), ..edited() };
        let duplicate_archive = journal(vec![duplicate.clone()]);
        assert!(merge(&original, &duplicate_archive, SAVED).unwrap().is_none());
        let new = Entry { at: SAVED, ..deleted() };
        let added = Archive { expires_at: SAVED + 17, entries: vec![duplicate, new.clone()], ..duplicate_archive };
        let combined = merge(&original, &added, SAVED).unwrap().unwrap();
        assert_eq!(combined.expires_at, SAVED + 17);
        assert!(combined.entries == [new, edited()]);
        let conflict = journal(vec![Entry { author: AUTHOR + 1, at: SAVED, ..edited() }]);
        assert!(matches!(merge(&original, &conflict, SAVED), Err(MergeError::Conflict)));
        let full = journal((0..MAX_ROWS).map(|offset| Entry { message: MESSAGE + 10 + offset as u64, ..edited() }).collect());
        assert!(matches!(merge(&full, &original, SAVED), Err(MergeError::Limit)));
    }

    #[test]
    fn exported_media_is_js_compatible_and_import_never_supplies_a_verified_media_fact() {
        let excerpts = Excerpts::new().unwrap();
        let image = MediaMask::from_bits(MediaMask::ATTACHMENT | MediaMask::IMAGE);
        let empty = MediaMask::from_bits(0);
        let source = journal(vec![
            Entry { media: image, ..edited() },
            Entry { media: empty, ..deleted() },
        ]);
        let portable = export(ROOM, &source, SAVED, &excerpts).unwrap();
        let mut root: Value = serde_json::from_str(&portable).unwrap();
        assert_eq!(root["entries"][0]["media"], 3);
        assert_eq!(root["entries"][1]["media"], 0);
        assert!(root["entries"][0].get("attachments").is_none());
        root["entries"][0]["attachments"] = json!([{"name":"externe.png","kind":"image"}]);
        root["entries"][1]["media"] = json!({"unsupported":true});
        let native = archive::encode(ROOM, &source.entries, SAVED, RETENTIONS_MS[0], &excerpts).unwrap();
        for value in [native, portable, root.to_string()] {
            let incoming = import(ROOM, value.as_bytes(), SAVED, &excerpts).unwrap();
            assert!(incoming.entries.iter().all(|row| row.media.is_none()));
        }

        let local = journal(vec![Entry { media: image, ..edited() }]);
        let imported = restore(ROOM, &root, &excerpts).unwrap();
        let merged = merge(&local, &imported, SAVED).unwrap().unwrap();
        assert_eq!(merged.entries.iter().find(|row| row.kind == Kind::Edited).unwrap().media, image);
        assert_eq!(merged.entries.iter().find(|row| row.kind == Kind::Deleted).unwrap().media, None);
    }

    #[test]
    fn exported_markers_are_js_compatible_but_never_trusted_from_an_import() {
        let excerpts = Excerpts::new().unwrap();
        for (scope, mention, label) in [(ROOM, GhostMention::General, "general"), (PRIVATE, GhostMention::Direct, "direct")] {
            let marked = Entry { ghost_mention: Some(mention), ..deleted() };
            let source = journal(vec![marked.clone()]);
            let portable = export(scope, &source, SAVED, &excerpts).unwrap();
            let root: Value = serde_json::from_str(&portable).unwrap();
            assert_eq!(root["entries"][0]["ghostPing"], label);
            let native = archive::encode(scope, &[marked], SAVED, RETENTIONS_MS[0], &excerpts).unwrap();
            for value in [portable, native] {
                let incoming = import(scope, value.as_bytes(), SAVED, &excerpts).unwrap();
                assert_eq!(incoming.entries[0].author, AUTHOR);
                assert_eq!(incoming.entries[0].ghost_mention, None);
            }
        }
    }

    #[test]
    fn portable_export_and_both_import_formats_do_not_prove_link_presence() {
        let excerpts = Excerpts::new().unwrap();
        let source = journal(vec![Entry {
            before: Some("[lien masqué]".to_owned()), has_link: Some(true), ..deleted()
        }]);
        let portable = export(ROOM, &source, SAVED, &excerpts).unwrap();
        assert!(!portable.contains("hasLink"));
        let native = archive::encode(ROOM, &source.entries, SAVED, RETENTIONS_MS[0], &excerpts).unwrap();
        assert!(native.contains("\"hasLink\":true"));
        for value in [native, portable] {
            let imported = import(ROOM, value.as_bytes(), SAVED, &excerpts).unwrap();
            assert_eq!(imported.entries[0].has_link, None);
        }
    }
}
