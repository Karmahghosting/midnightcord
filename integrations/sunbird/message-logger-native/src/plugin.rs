/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell as LocalCell, RefCell};
use std::collections::BTreeSet;
use std::rc::Rc;

use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, now, sleep},
    json::{Kind as JsonKind, Value as JsonValue},
    settings::{Choice as SettingChoice, Kind as SettingKind, Select, Spec, SwitchSpec, Value, define, get},
    storage,
    stores::{Cell, sql},
    types::Place,
    ui::{
        Action, Align, Button, ButtonStyle, Choice, Component, Decorator, Dialog, DialogSize, Input,
        InputStyle, MenuAction, Mounted, Node, Piece, Rendered, Scroll, Space, Stack, Text, TextStyle,
        UiError, add_message_action,
        choose, current_place, decorate, open_dialog, toast,
    },
};
use sunbird_sdk::{Decoration, Event as Gateway};

#[path = "archive_workflow.rs"]
mod archive_workflow;
use archive_workflow::{
    close_import, copy_displayed_value, copy_filtered_history, erase_archive, erase_displayed_history, export_archive,
    import_event, open_archive, open_displayed_source,
    open_import, panel_current, reset_archive_expiry, retention_setting, save_archive, verify_panel, watch_archive,
    watch_archive_expiry, watch_import,
};

#[path = "exclusion_workflow.rs"]
mod exclusion_workflow;
use exclusion_workflow::{close_exclusions, exclusion_event, open_exclusions, watch_exclusions};

use crate::{
    anchors::Anchors,
    archive::{self, Archive, ScopeKey},
    diff::differences,
    excerpt::Excerpts,
    excerpt_copy::{CopyKind, CopyPage, has_filter_excerpt},
    exclusions::{self, Exclusions},
    journal::{CacheLimit, Entry, GhostMention, Journal, Kind, Revision, Version},
    media::MediaMask,
    message_menu_scope::Selection,
    query::{Filter as QueryFilter, MAX_QUERY_BYTES},
    source_navigation::{Destination, SourceEntry, SourcePage},
    timestamp::current_civil_time,
};

const OPEN: &str = "openMessageLogger";
const TRACK_ROOM: &str = "trackMessageLoggerRoom";
const CLEAR: &str = "clearMessageLogger";
const EDITS: &str = "messageLoggerLogEdits";
const DELETES: &str = "messageLoggerLogDeletes";
const IGNORE_BOTS: &str = "messageLoggerIgnoreBots";
const IGNORE_SELF: &str = "messageLoggerIgnoreSelf";
const IGNORE_SELF_EDITS: &str = "messageLoggerIgnoreSelfEdits";
const ALLOW_PRIVATE: &str = "messageLoggerAllowPrivate";
const INLINE_EDITS: &str = "messageLoggerInlineEdits";
const SHOW_DIFFS: &str = "messageLoggerShowEditDiffs";
const DETECT_MENTIONS: &str = "messageLoggerDetectGhostPings";
const INDEX_MEDIA: &str = "messageLoggerIndexMedia";
const PAGE_LENGTH: &str = "messageLoggerPageSize";
const CACHE_LIMIT: &str = "messageLoggerCacheLimit";
const SORT_NEWEST: &str = "messageLoggerSortNewest";
const EDIT_EXCLUSIONS: &str = "messageLoggerEditExclusions";
const ARCHIVE_DURATION: &str = "messageLoggerArchiveDuration";
const SAVE_ARCHIVE: &str = "messageLoggerSaveArchive";
const OPEN_ARCHIVE: &str = "messageLoggerOpenArchive";
const ERASE_ARCHIVE: &str = "messageLoggerEraseArchive";
const EXPORT_ARCHIVE: &str = "messageLoggerExportArchive";
const IMPORT_ARCHIVE: &str = "messageLoggerImportArchive";
const TITLE: &str = "Journal des messages";
const FILTER_COPY_TITLE: &str = "Copier les extraits du filtre";
const MENU: u32 = 1;
const REMOVE: u32 = 2;
const WATCH: u32 = u32::MAX;
const CAPTURE: u32 = u32::MAX - 1;
const FILTER_VIEW: u32 = u32::MAX - 2;
const ARCHIVE_WATCH: u32 = u32::MAX - 3;
const IMPORT_WATCH: u32 = u32::MAX - 4;
const EXCLUSIONS_WATCH: u32 = u32::MAX - 5;
const ARCHIVE_EXPIRY: u32 = u32::MAX - 6;
const TAG_STRIDE: u32 = 32;
const REFRESH: u32 = 1;
const STOP: u32 = 2;
const NEXT_PAGE: u32 = 3;
const PREVIOUS: u32 = 4;
const SHOW_ALL: u32 = 5;
const QUERY_FIELD: u32 = 6;
const QUERY_CLEAR: u32 = 7;
const KIND_ALL: u32 = 8;
const KIND_EDITED: u32 = 9;
const KIND_DELETED: u32 = 10;
const SORT: u32 = 11;
const SAVE_BUTTON: u32 = 12;
const ERASE_BUTTON: u32 = 13;
const EXPORT_BUTTON: u32 = 14;
const KIND_DELETED_MENTIONS: u32 = 15;
const PAGE_LENGTHS: [usize; 4] = [3, 5, 10, 20];
const _: () = assert!(PAGE_LENGTHS[PAGE_LENGTHS.len() - 1] < TAG_STRIDE as usize);
const VERIFY_INTERVAL: u64 = 5_000;
const ROOM: &str = concat!(
    "WITH active AS (",
    include_str!("../../typing-indicator/src/foreground.sql"),
    include_str!("../../event-logs/src/verify-active.sql"),
);
const VERIFY_SCOPE: &str = concat!(include_str!("scope.sql"), "SELECT 1 FROM scope");
const VERIFY_CAPTURE: &str = concat!(
    include_str!("scope.sql"), include_str!("capture-scope.sql"),
    include_str!("capture-policy.sql"), "SELECT 1 FROM capture_scope",
);
const VERIFY_ARCHIVE_SCOPE: &str = concat!(include_str!("scope.sql"), include_str!("archive-witness.sql"));
const WITNESS: &str = concat!(
    include_str!("scope.sql"), include_str!("witness.sql"),
    include_str!("capture-policy.sql"),
    include_str!("verified-message.sql"),
);
const ANCHORS: &str = concat!(
    include_str!("scope.sql"), include_str!("rendered-anchors.sql"),
    include_str!("capture-policy.sql"),
    include_str!("verified-message.sql"),
);
const WITNESS_RESULT: &str = include_str!("witness-result.sql");
const SOURCE_WITNESS: &str = concat!(
    include_str!("scope.sql"), include_str!("witness.sql"),
    include_str!("capture-policy.sql"), include_str!("verified-message.sql"),
    "SELECT 1 FROM verified",
);
const ANCHORS_RESULT: &str = include_str!("rendered-anchors-result.sql");
const MEDIA_EVIDENCE: &str = include_str!("media-evidence.sql");
const MEDIA_DISABLED: &str = include_str!("media-disabled.sql");

#[derive(Clone, Copy, PartialEq, Eq)]
struct Scope {
    owner: u64,
    channel: u64,
    guild: Option<u64>,
}

impl Scope {
    fn current(self) -> bool {
        foreground().is_some_and(|(owner, place)| {
            owner == self.owner && place.channel == Some(self.channel)
                && place.guild.is_none_or(|guild| Some(guild) == self.guild)
                && (self.guild.is_some() || enabled(ALLOW_PRIVATE))
        })
    }

    fn accepts(self, selection: Selection) -> bool {
        selection.account == self.owner && selection.channel == self.channel
            && selection.guild.is_none_or(|guild| Some(guild) == self.guild)
    }

    fn archive_key(self) -> ScopeKey {
        ScopeKey { owner: self.owner, channel: self.channel, guild: self.guild }
    }

    fn args(self) -> Vec<String> {
        vec![
            self.owner.to_string(), self.channel.to_string(),
            self.guild.map_or_else(String::new, |guild| guild.to_string()),
        ]
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Selected {
    selection: Selection,
    author: u64,
}

struct Session {
    token: u32,
    scope: Scope,
    capture: Rc<str>,
    journal: Journal,
    anchors: Option<Anchors>,
    inline: bool,
    indexing: Indexing,
    verified_at: u64,
    _subscriptions: Vec<Subscription>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Consent {
    ticket: u32,
    message: Option<u64>,
}

#[derive(Clone)]
struct View {
    message: Option<u64>,
    kind: ViewKind,
    query: Option<String>,
    newest: bool,
    page: usize,
}

impl View {
    fn new(message: Option<u64>) -> Self {
        Self { message, kind: ViewKind::All, query: Some(String::new()), newest: enabled(SORT_NEWEST), page: 0 }
    }

    fn set_query(&mut self, value: String) {
        self.query = (value.len() <= MAX_QUERY_BYTES).then_some(value);
        self.page = 0;
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ViewKind { All, Edited, Deleted, DeletedMentions }

impl ViewKind {
    fn filter(self, query: QueryFilter) -> QueryFilter {
        match self {
            Self::All => query,
            Self::Edited => query.with_kind(Some(Kind::Edited)),
            Self::Deleted => query.with_kind(Some(Kind::Deleted)),
            Self::DeletedMentions => query.with_deleted_mentions(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum HistoryPin { Active(u32), Saved(Scope) }

impl HistoryPin {
    fn scope(self) -> Option<Scope> {
        match self {
            Self::Active(token) => current(Some(token)).map(|(_, scope)| scope),
            Self::Saved(scope) => Some(scope),
        }
    }
}

struct SavedJournal {
    scope: Scope,
    raw: String,
    archive: Archive,
    checked_at: u64,
}

enum History { Active(u32), Saved(SavedJournal) }

impl History {
    fn pin(&self) -> HistoryPin {
        match self { Self::Active(token) => HistoryPin::Active(*token), Self::Saved(saved) => HistoryPin::Saved(saved.scope) }
    }

    fn allows_sources(&self) -> bool {
        match self {
            Self::Active(_) => true,
            Self::Saved(saved) => archive::has_local_provenance(saved.scope.archive_key(), &saved.raw),
        }
    }

    fn contains_source(&self, entry: SourceEntry) -> bool {
        let matches = |row: &Entry| SourceEntry::from_entry(row) == Some(entry);
        match self {
            Self::Active(token) => SESSION.with_borrow(|slot| {
                slot.as_ref().is_some_and(|session| session.token == *token && session.journal.entries.iter().any(matches))
            }),
            Self::Saved(saved) => saved.archive.entries.iter().any(matches),
        }
    }
}

struct ErasePage {
    tag: u32,
    messages: Vec<u64>,
    versions: Vec<Entry>,
}

impl ErasePage {
    fn new(rows: &[Entry], visible: &[&Entry]) -> Option<Self> {
        let mut messages = Vec::new();
        for entry in visible.iter().filter(|entry| entry.kind != Kind::Followed) {
            if !messages.contains(&entry.message) { messages.push(entry.message); }
        }
        if messages.is_empty() { return None; }
        let tag = next_tag()?;
        let versions = rows.iter().filter(|entry| messages.contains(&entry.message)).cloned().collect();
        Some(Self { tag, messages, versions })
    }

    fn selection(&self, action: u32) -> Option<(BTreeSet<u64>, Vec<Entry>)> {
        let offset = action.checked_sub(self.tag)? as usize;
        let messages: BTreeSet<_> = if offset == 0 {
            self.messages.iter().copied().collect()
        } else {
            [*self.messages.get(offset - 1)?].into()
        };
        let versions = self.versions.iter().filter(|entry| messages.contains(&entry.message)).cloned().collect();
        Some((messages, versions))
    }
}

struct PageResults {
    root: Node,
    erase: Option<ErasePage>,
    copy: Option<CopyPage>,
    sources: Option<SourcePage>,
    filtered_copy: Option<u32>,
}

struct Panel {
    tag: u32,
    history: History,
    view: View,
    pending: bool,
    refreshing: bool,
    force_verify: bool,
    displayed_kind: ViewKind,
    root: Node,
    search: Node,
    query: Node,
    query_tag: u32,
    kinds: Vec<Node>,
    results: PageResults,
    _mount: Mounted,
}

enum Witness { Verified(Version), Absent, Invalid, Unverified, Retry }

enum AnchorFailure { RoomUnverified, QueryFailed }

thread_local! {
    static FILTER: RefCell<Option<Excerpts>> = const { RefCell::new(None) };
    static EXPECTED: LocalCell<Option<u64>> = const { LocalCell::new(None) };
    static NEXT: LocalCell<u32> = const { LocalCell::new(32) };
    static CONSENT: LocalCell<Option<Consent>> = const { LocalCell::new(None) };
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    static DRAWING: RefCell<Option<Decorator>> = const { RefCell::new(None) };
    static PANEL: RefCell<Option<Panel>> = const { RefCell::new(None) };
    static VIEW_REQUEST: LocalCell<Option<u32>> = const { LocalCell::new(None) };
    static ARCHIVE_REQUEST: LocalCell<Option<u32>> = const { LocalCell::new(None) };
    static MENU_ACTIONS: RefCell<Vec<Action>> = const { RefCell::new(Vec::new()) };
}

fn next_tag() -> Option<u32> {
    let current = NEXT.get();
    NEXT.set(current.checked_add(TAG_STRIDE).filter(|tag| *tag < ARCHIVE_EXPIRY)?);
    Some(current)
}

fn enabled(key: &str) -> bool { matches!(get(key), Value::Switch(true)) }

fn detect_mentions() -> bool { enabled(DELETES) && enabled(DETECT_MENTIONS) }

#[derive(Clone, Copy, Default)]
struct Indexing {
    mentions: bool,
    media: bool,
}

impl Indexing {
    fn requested() -> Self {
        Self { mentions: detect_mentions(), media: enabled(INDEX_MEDIA) }
    }

    fn query(self, source: &str, result: &str) -> String {
        [source, if self.media { MEDIA_EVIDENCE } else { MEDIA_DISABLED }, result].concat()
    }
}

fn foreground_owner() -> Option<u64> {
    let owner = current_user().filter(|&owner| owner != 0)?;
    EXPECTED.get().is_none_or(|expected| expected == owner).then_some(owner)
}

fn foreground() -> Option<(u64, Place)> {
    let owner = foreground_owner()?;
    let place = current_place();
    (current_user() == Some(owner)).then_some((owner, place))
}

fn close_view() {
    VIEW_REQUEST.set(None);
    ARCHIVE_REQUEST.set(None);
    PANEL.take();
    close_import();
}

fn stop() {
    CONSENT.set(None);
    SESSION.take();
    DRAWING.take();
    close_view();
}

fn current(token: Option<u32>) -> Option<(u32, Scope)> {
    let (active, scope, still_running) = SESSION.with_borrow(|slot| {
        let session = slot.as_ref()?;
        Some((session.token, session.scope, session.journal.current(now())))
    })?;
    if token.is_some_and(|token| active != token) { return None; }
    if !still_running || !scope.current() {
        stop();
        return None;
    }
    Some((active, scope))
}

fn unset(value: Option<JsonValue>) -> bool {
    value.is_none_or(|value| matches!(value.kind(), JsonKind::Null) || value.boolean() == Some(false))
}

fn eligible(message: &Message) -> Option<Selected> {
    let (owner, place) = foreground()?;
    let selection = Selection::new(Some(owner), place.channel, place.guild, message.channel(), message.guild(), message.id())?;
    if message.flags().intersects(
        MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
            | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HAS_SNAPSHOT
            | MessageFlags::HIDDEN_SUSPENDED_USER | MessageFlags::IS_VOICE_MESSAGE | MessageFlags::IS_COMPONENTS_V2
    ) { return None; }
    let author = message.author()?;
    let author_id = author.id().filter(|&id| id >= 10_000_000_000_000_000)?;
    if (enabled(IGNORE_BOTS) && author.bot()) || (enabled(IGNORE_SELF) && owner == author_id) { return None; }

    let json = message.json();
    if json.kind() != JsonKind::Object
        || !json.get("type").is_some_and(|kind| matches!(kind.kind(), JsonKind::Number) && matches!(kind.integer(), Some(0 | 19)))
        || ["deleted", "hidden", "redacted", "unavailable"].into_iter().any(|key| !unset(json.get(key)))
        || ["deleted_at", "webhook_id"].into_iter().any(|key| json.get(key).is_some_and(|value| value.kind() != JsonKind::Null))
    {
        return None;
    }
    (current_user() == Some(owner)).then_some(Selected { selection, author: author_id })
}

fn version_excerpt(content: Option<&str>) -> (Option<String>, Option<bool>) {
    content.and_then(|content| FILTER.with_borrow(|filter| filter.as_ref()?.prepare_with_link(content)))
        .map_or((None, None), |visible| (visible.text, Some(visible.has_link)))
}

struct CapturePolicy {
    owner: u64,
    source: String,
    lists: Exclusions,
    encoded: Rc<str>,
}

impl CapturePolicy {
    fn for_account(owner: u64) -> Option<Self> {
        if foreground_owner() != Some(owner) { return None; }
        let key = exclusions::storage_key(owner)?;
        let source = match storage::get(&key) {
            Some(value) => value,
            None => {
                // Sunbird's get returns None for damaged storage as well as an absent key.
                // The fallible set distinguishes those cases without replacing an unreadable file.
                let initial = exclusions::encode(owner, &Exclusions::default())?;
                storage::set(&key, &initial).ok()?;
                if storage::get(&key).as_deref() != Some(initial.as_str()) { return None; }
                initial
            }
        };
        let lists = exclusions::read(owner, Some(&source))?;
        let encoded = exclusions::encode(owner, &lists)?.into();
        Some(Self { owner, source, lists, encoded })
    }

    fn current(&self) -> bool {
        foreground_owner() == Some(self.owner) && exclusions::storage_key(self.owner)
            .is_some_and(|key| storage::get(&key).as_deref() == Some(self.source.as_str()))
    }

    fn accepts(&self, scope: Scope, author: u64) -> bool {
        self.owner == scope.owner && self.lists.allows_author(author, scope.channel, scope.guild)
    }
}

fn visible_version(message: &Message) -> Option<Version> {
    let edit = match message.json().get("edited_timestamp") {
        Some(value) if value.kind() != JsonKind::Null => Some(Revision::parse(&value.text()?, now())?),
        _ => None,
    };
    let (excerpt, has_link) = version_excerpt(message.content().as_deref());
    Some(Version { edited: edit, excerpt, has_link, mention: None, media: None })
}

async fn verify_room(owner: u64, channel: u64, guild: Option<u64>) -> Option<Scope> {
    let result = sql(ROOM.to_owned(), vec![owner.to_string(), channel.to_string()]).await.ok()?;
    if let [row] = result.rows.as_slice() {
        if let [Cell::Text(cached_guild)] = row.as_slice() {
            let id = cached_guild.parse::<u64>().ok().filter(|&id| id != 0 && id.to_string() == *cached_guild)?;
            let scope = Scope { owner, channel, guild: Some(id) };
            return (guild.is_none_or(|guild| guild == id) && scope.current()).then_some(scope);
        }
    }
    let private = Scope { owner, channel, guild: None };
    if guild.is_some() || !private.current() || !room_is_verified(private).await { return None; }
    private.current().then_some(private)
}

fn decode_version(edited: &Cell, content: &Cell, mention: &Cell, media: &Cell, observed_at: u64) -> Option<Version> {
    let edited = match edited {
        Cell::Null => None,
        Cell::Text(date) => Some(Revision::parse(date, observed_at)?),
        _ => return None,
    };
    let (excerpt, has_link) = match content {
        Cell::Text(content) => version_excerpt(Some(content)),
        Cell::Null => (None, None),
        _ => return None,
    };
    let mention = match mention {
        Cell::Null => None,
        Cell::Text(tag) if tag == "direct" => Some(GhostMention::Direct),
        Cell::Text(tag) if tag == "general" => Some(GhostMention::General),
        _ => return None,
    };
    let media = match media {
        Cell::Null => None,
        Cell::Integer(bits) => Some(MediaMask::from_bits(u8::try_from(*bits).ok()?)?),
        _ => return None,
    };
    Some(Version { edited, excerpt, has_link, mention, media })
}

fn id_cell(cell: &Cell) -> Option<u64> {
    let Cell::Text(text) = cell else { return None; };
    let id = text.parse::<u64>().ok()?;
    (id >= 10_000_000_000_000_000 && id.to_string() == *text).then_some(id)
}

async fn read_anchors(scope: Scope, ids: &[u64], indexing: Indexing, capture: &str) -> Result<Vec<(u64, u64, Version)>, AnchorFailure> {
    let ids_json = ids.iter().map(|id| format!("\"{id}\"")).collect::<Vec<_>>().join(",");
    let mut args = scope.args();
    args.extend([
        format!("[{ids_json}]"), u8::from(enabled(IGNORE_BOTS)).to_string(), u8::from(enabled(IGNORE_SELF)).to_string(),
        u8::from(indexing.mentions).to_string(), capture.to_owned(), u8::from(indexing.media).to_string(),
    ]);
    let result = sql(indexing.query(ANCHORS, ANCHORS_RESULT), args).await.map_err(|_| AnchorFailure::QueryFailed)?;
    let (status, candidates) = result.rows.split_first().ok_or(AnchorFailure::RoomUnverified)?;
    if !matches!(status.as_slice(),
        [Cell::Text(state), Cell::Null, Cell::Null, Cell::Null, Cell::Null, Cell::Null] if state == "verified")
        || candidates.len() > ids.len()
    {
        return Err(AnchorFailure::RoomUnverified);
    }
    let at = now();
    let mut verified = Vec::new();
    for row in candidates {
        let [message, author, edited, content, mention, media] = row.as_slice() else { return Err(AnchorFailure::RoomUnverified); };
        let Some(message) = id_cell(message).filter(|message| ids.contains(message)) else {
            return Err(AnchorFailure::RoomUnverified);
        };
        if verified.iter().any(|(id, _, _)| *id == message) { return Err(AnchorFailure::RoomUnverified); }
        let Some(author) = id_cell(author) else { continue; };
        let Some(version) = decode_version(edited, content, mention, media, at) else { continue; };
        verified.push((message, author, version));
    }
    Ok(verified)
}

async fn read(scope: Scope, message: u64, author: u64, indexing: Indexing, capture: &str) -> Witness {
    let author_text = author.to_string();
    let mut args = scope.args();
    args.extend([
        message.to_string(), author_text.clone(), u8::from(indexing.mentions).to_string(),
        capture.to_owned(), u8::from(indexing.media).to_string(),
    ]);
    let Ok(result) = sql(indexing.query(WITNESS, WITNESS_RESULT), args).await else { return Witness::Retry; };
    let [row] = result.rows.as_slice() else { return Witness::Unverified; };
    match row.as_slice() {
        [Cell::Text(state), Cell::Null, Cell::Null, Cell::Null, Cell::Null, Cell::Null] => match state.as_str() {
            "absent" => Witness::Absent,
            "invalid" => Witness::Invalid,
            _ => Witness::Unverified,
        },
        [Cell::Text(state), Cell::Text(observed), edited, content, mention, media] if state == "verified" && observed == &author_text => {
            decode_version(edited, content, mention, media, now()).map_or(Witness::Invalid, Witness::Verified)
        }
        _ => Witness::Unverified,
    }
}

async fn source_message_is_verified(scope: Scope, source: SourceEntry, capture: &str) -> bool {
    let mut args = scope.args();
    args.extend([source.message.to_string(), source.author.to_string(), "0".to_owned(), capture.to_owned(), "0".to_owned()]);
    sql(SOURCE_WITNESS.to_owned(), args).await
        .is_ok_and(|proof| matches!(proof.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)])))
}

fn label(tag: u32, text: String, style: TextStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Text(Text { value: text, style, color: None }))
}

fn button_style(label: &str, style: ButtonStyle, active: bool) -> Component {
    Component::Button(Button { label: label.to_owned(), icon: None, style, active, disabled: false })
}

fn button(tag: u32, label: &str, style: ButtonStyle) -> Result<Node, UiError> {
    Node::create(tag, &button_style(label, style, false))
}

fn lines(tag: u32, list: &Node, entry: &Entry, show_diffs: bool, erase: Option<u32>, copy: [Option<u32>; CopyKind::ALL.len()],
    source: Option<(u32, Destination)>
) -> Result<(), UiError> {
    let at = current_civil_time(entry.at, 0).map(|time| format!("{time} UTC")).unwrap_or_default();
    let summary = match entry.kind {
        Kind::Followed => "Message suivi",
        Kind::Edited => "Message modifié",
        Kind::Deleted => match entry.ghost_mention {
            Some(GhostMention::Direct) => "Mention de ton compte supprimée",
            Some(GhostMention::General) => "Mention générale supprimée",
            None => "Message supprimé",
        },
    };
    let row = Node::create(tag, &Component::Column(Stack { gap: Space::Xs, align: Align::Stretch, wrap: false }))?;
    row.insert(&label(tag, format!("{summary} · {at}"), TextStyle::Label)?, None);
    row.insert(&label(tag, format!("Message {} · Auteur {}", entry.message, entry.author), TextStyle::Muted)?, None);
    if let Some(media) = entry.media.filter(|mask| mask.bits() != 0) {
        let labels = [
            (MediaMask::ATTACHMENT, "Pièce jointe"), (MediaMask::IMAGE, "Image"),
            (MediaMask::VIDEO, "Vidéo"), (MediaMask::EMBED, "Aperçu intégré"),
        ].into_iter().filter_map(|(kind, title)| media.contains(kind).then_some(title)).collect::<Vec<_>>();
        row.insert(&label(tag, labels.join(" · "), TextStyle::Muted)?, None);
    }
    match entry.kind {
        Kind::Edited => {
            if let Some(before) = &entry.before { row.insert(&label(tag, format!("Avant · {before}"), TextStyle::Muted)?, None); }
            if let Some(after) = &entry.after { row.insert(&label(tag, format!("Après · {after}"), TextStyle::Body)?, None); }
            if show_diffs {
                if let Some(changes) = entry.before.as_deref().zip(entry.after.as_deref())
                    .and_then(|(before, after)| differences(before, after))
                {
                    if !changes.removed.is_empty() {
                        row.insert(&label(tag, format!("Retiré · {}", changes.removed), TextStyle::Label)?, None);
                    }
                    if !changes.added.is_empty() {
                        row.insert(&label(tag, format!("Ajouté · {}", changes.added), TextStyle::Label)?, None);
                    }
                }
            }
        }
        Kind::Followed => {
            if let Some(body) = &entry.after { row.insert(&label(tag, body.clone(), TextStyle::Body)?, None); }
        }
        Kind::Deleted => {
            if let Some(body) = &entry.before {
                row.insert(&label(tag, format!("Dernière version · {body}"), TextStyle::Body)?, None);
            }
        }
    }
    for (kind, action) in CopyKind::ALL.into_iter().zip(copy) {
        if let Some(action) = action {
            row.insert(&button(action, kind.title(), ButtonStyle::Ghost)?, None);
        }
    }
    if let Some(erase) = erase {
        row.insert(&button(erase, "Effacer l’historique de ce message", ButtonStyle::Ghost)?, None);
    }
    if let Some((action, destination)) = source {
        row.insert(&button(action, destination.label(), ButtonStyle::Ghost)?, None);
    }
    list.insert(&row, None);
    Ok(())
}

async fn room_is_verified(scope: Scope) -> bool {
    let room = sql(VERIFY_SCOPE.to_owned(), scope.args()).await;
    room.is_ok_and(|room| matches!(room.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)])))
}

async fn capture_room_is_verified(scope: Scope, capture: &str) -> bool {
    let mut args = scope.args();
    args.push(capture.to_owned());
    sql(VERIFY_CAPTURE.to_owned(), args).await
        .is_ok_and(|room| matches!(room.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)])))
}

async fn live_room_is_verified(token: u32, scope: Scope) -> bool {
    let capture = SESSION.with_borrow(|slot| {
        slot.as_ref().filter(|session| session.token == token && session.scope == scope)
            .map(|session| Rc::clone(&session.capture))
    });
    let Some(capture) = capture else { return false; };
    capture_room_is_verified(scope, &capture).await
}

fn mark_verified(token: u32) {
    let at = now();
    let renew = SESSION.with_borrow_mut(|slot| {
        let Some(session) = slot.as_mut().filter(|session| session.token == token) else { return Vec::new(); };
        let stale = !inline_fresh(session, at);
        session.verified_at = at;
        if session.inline && stale { session.journal.inline_ids() } else { Vec::new() }
    });
    for id in renew { redraw(Some(id)); }
}

fn inline_fresh(session: &Session, at: u64) -> bool {
    at >= session.verified_at && at - session.verified_at <= VERIFY_INTERVAL + 1_000
}

fn invalidate_history(token: u32, changed: Option<u64>) {
    let redraws = SESSION.with_borrow_mut(|slot| {
        let Some(session) = slot.as_mut().filter(|session| session.token == token) else { return Default::default(); };
        let mut ids = session.journal.take_redraws();
        if !session.inline { return Default::default(); }
        if let Some(id) = changed { ids.insert(id); }
        if let Some(anchors) = session.anchors.as_mut() {
            for &id in &ids {
                // A forced redraw can revisit the host's off-screen cache. Retired IDs
                // being redrawn to erase a preview are not new visible-message anchors.
                if !session.journal.contains(id) { anchors.suppress(id); }
            }
        }
        ids
    });
    for id in redraws { redraw(Some(id)); }
}

const KINDS: [(u32, ViewKind, &str); 4] = [
    (KIND_ALL, ViewKind::All, "Tout"),
    (KIND_EDITED, ViewKind::Edited, "Modifications"),
    (KIND_DELETED, ViewKind::Deleted, "Suppressions"),
    (KIND_DELETED_MENTIONS, ViewKind::DeletedMentions, "Mentions supprimées"),
];

fn history_rows(history: &History) -> Option<Vec<Entry>> {
    match history {
        History::Active(token) => SESSION.with_borrow(|slot| {
            slot.as_ref().filter(|session| session.token == *token).map(|session| session.journal.entries.iter().cloned().collect())
        }),
        History::Saved(saved) => Some(saved.archive.entries.clone()),
    }
}

fn matching_entries<'a>(rows: &'a [Entry], scope: Scope, view: &View) -> Option<Vec<&'a Entry>> {
    let filter = QueryFilter::parse(view.query.as_deref()?)?;
    let filter = view.kind.filter(filter).in_scope(scope.channel, scope.guild);
    Some(filter.entries(rows, view.message, view.newest))
}

fn results(tag: u32, rows: &[Entry], saved: bool, allow_sources: bool, scope: Scope, view: &mut View) -> Result<PageResults, UiError> {
    let matching = matching_entries(rows, scope, view);
    let valid_filter = matching.is_some();
    let matching = matching.unwrap_or_default();
    let count = matching.len();
    let size = page_length();
    let pages = count.div_ceil(size).max(1);
    view.page = view.page.min(pages - 1);
    let start = view.page * size;
    let visible = &matching[start..count.min(start + size)];
    let erase = ErasePage::new(rows, visible);
    let filtered_copy = if !saved && matching.iter().any(|entry| has_filter_excerpt(entry)) { next_tag() } else { None };
    let copy = if visible.is_empty() {
        None
    } else {
        next_tag().zip(next_tag()).map(|(text, ids)| CopyPage::new([text, ids], visible))
    };
    let sources = if allow_sources && !visible.is_empty() {
        next_tag().and_then(|tag| SourcePage::new(tag, visible))
    } else { None };
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    let list = Node::create(tag, &Component::Scroll(Scroll { max_height: Some(360), columns: 1 }))?;
    let summary = if !valid_filter {
        "Recherche invalide. Vérifie les filtres et les dates.".to_owned()
    } else if count == 0 {
        "Aucune entrée ne correspond à la recherche.".to_owned()
    } else {
        format!("{count} {} · Page {} sur {pages}", if count == 1 { "entrée" } else { "entrées" }, view.page + 1)
    };
    root.insert(&label(tag, summary, TextStyle::Muted)?, None);
    if count > 0 {
        let show_diffs = enabled(SHOW_DIFFS);
        let mut shown = BTreeSet::new();
        for (index, entry) in visible.iter().enumerate() {
            let action = erase.as_ref().and_then(|actions| {
                if actions.messages.len() < 2 || entry.kind == Kind::Followed { return None; }
                let index = actions.messages.iter().position(|id| *id == entry.message)?;
                shown.insert(entry.message).then_some(actions.tag + 1 + index as u32)
            });
            let copy_actions = CopyKind::ALL.map(|kind| copy.as_ref().and_then(|page| page.action_at(kind, index)));
            let source = sources.as_ref().and_then(|page| page.action_at(index));
            lines(tag, &list, entry, show_diffs, action, copy_actions, source)?;
        }
        root.insert(&list, None);
    }
    let buttons = Node::create(tag, &Component::Row(Stack { gap: Space::Sm, align: Align::Center, wrap: true }))?;
    if view.page > 0 { buttons.insert(&button(tag + PREVIOUS, "Précédent", ButtonStyle::Ghost)?, None); }
    if view.page + 1 < pages { buttons.insert(&button(tag + NEXT_PAGE, "Suivant", ButtonStyle::Ghost)?, None); }
    if view.message.is_some() { buttons.insert(&button(tag + SHOW_ALL, "Tous les messages", ButtonStyle::Ghost)?, None); }
    if count > 1 {
        let order = if view.newest { "Plus anciens d’abord" } else { "Plus récents d’abord" };
        buttons.insert(&button(tag + SORT, order, ButtonStyle::Ghost)?, None);
    }
    buttons.insert(&button(tag + REFRESH, "Actualiser", ButtonStyle::Secondary)?, None);
    if let Some(actions) = &erase {
        let label = if actions.messages.len() == 1 { "Effacer l’historique de ce message" }
            else { "Effacer l’historique des messages affichés" };
        buttons.insert(&button(actions.tag, label, ButtonStyle::Ghost)?, None);
    }
    if saved {
        buttons.insert(&button(tag + EXPORT_BUTTON, "Copier en JSON", ButtonStyle::Secondary)?, None);
        buttons.insert(&button(tag + ERASE_BUTTON, "Effacer la copie", ButtonStyle::Danger)?, None);
        buttons.insert(&button(tag + STOP, "Fermer", ButtonStyle::Ghost)?, None);
    } else {
        if let Some(action) = filtered_copy {
            buttons.insert(&button(action, FILTER_COPY_TITLE, ButtonStyle::Secondary)?, None);
        }
        if rows.iter().any(|entry| entry.kind != Kind::Followed) {
            buttons.insert(&button(tag + SAVE_BUTTON, "Enregistrer une copie", ButtonStyle::Secondary)?, None);
        }
        buttons.insert(&button(tag + STOP, "Arrêter et effacer", ButtonStyle::Danger)?, None);
    }
    root.insert(&buttons, None);
    Ok(PageResults { root, erase, copy, filtered_copy, sources })
}

fn search_input(tag: u32) -> Result<Node, UiError> {
    Node::create(tag, &Component::Input(Input {
        initial: String::new(), placeholder: "Rechercher un texte, from:ID ou has:link".to_owned(),
        style: InputStyle::Search, multiline: false,
    }))
}

fn mount_panel(tag: u32, history: History, mut view: View) -> Result<Panel, UiError> {
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    let search = Node::create(tag, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: false }))?;
    let query_tag = tag + QUERY_FIELD;
    let query = search_input(query_tag)?;
    search.insert(&query, None);
    search.insert(&button(tag + QUERY_CLEAR, "Effacer la recherche", ButtonStyle::Ghost)?, None);
    root.insert(&search, None);
    let choices = Node::create(tag, &Component::Row(Stack { gap: Space::Sm, align: Align::Center, wrap: true }))?;
    let mut kinds = Vec::new();
    for (offset, kind, title) in KINDS {
        let item = Node::create(tag + offset, &button_style(title, ButtonStyle::Pill, view.kind == kind))?;
        choices.insert(&item, None);
        kinds.push(item);
    }
    root.insert(&choices, None);
    let rows = history_rows(&history).ok_or(UiError::Refused)?;
    let pin = history.pin();
    let scope = pin.scope().ok_or(UiError::Refused)?;
    let results = results(tag, &rows, matches!(pin, HistoryPin::Saved(_)), history.allows_sources(), scope, &mut view)?;
    root.insert(&results.root, None);
    let (heading, subtitle) = match &history {
        History::Active(_) => (TITLE, Some(if tracking_room() { "Suivi des messages visibles" } else { "Messages suivis individuellement" }.to_owned())),
        History::Saved(saved) => {
            let heading = if archive::restored(saved.scope.archive_key(), &saved.raw) {
                "Historique issu d’une copie JSON"
            } else {
                "Historique sauvegardé"
            };
            (heading, current_civil_time(saved.archive.expires_at, 0).map(|date| format!("Expire le {date} UTC")))
        }
    };
    let mounted = open_dialog(&Dialog { title: heading.to_owned(), subtitle, size: DialogSize::Medium }, &root, None)?;
    Ok(Panel {
        tag, history, displayed_kind: view.kind, view, pending: false, refreshing: false, force_verify: false,
        root, search, query, query_tag, kinds, results, _mount: mounted,
    })
}

async fn show(message: Option<u64>) {
    let Some((token, scope)) = current(None) else {
        return toast("Choisis un message à suivre depuis son menu dans la conversation active.");
    };
    let Some(tag) = next_tag() else { return; };
    VIEW_REQUEST.set(Some(tag));
    let verified = live_room_is_verified(token, scope).await;
    if VIEW_REQUEST.get() != Some(tag) || current(Some(token)).is_none() { return; }
    if !verified { return stop(); }
    mark_verified(token);
    close_import();
    close_exclusions();
    PANEL.take();
    match mount_panel(tag, History::Active(token), View::new(message)) {
        Ok(panel) if VIEW_REQUEST.get() == Some(tag) && current(Some(token)).is_some() => PANEL.set(Some(panel)),
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher le journal dans ce client."),
    }
}

fn update_view(tag: u32, force_verify: bool, update: impl FnOnce(&mut Panel)) {
    let schedule = PANEL.with_borrow_mut(|slot| {
        let Some(panel) = slot.as_mut().filter(|panel| panel.tag == tag) else { return false; };
        update(panel);
        let schedule = !panel.pending && !panel.refreshing;
        panel.pending = true;
        panel.force_verify |= force_verify;
        schedule
    });
    if schedule { defer(FILTER_VIEW, u64::from(tag)); }
}

fn clear_search(tag: u32) {
    let Some(query_tag) = next_tag() else { return; };
    let Ok(input) = search_input(query_tag) else { return toast("Impossible d’effacer le champ de recherche."); };
    update_view(tag, false, |panel| {
        panel.search.insert(&input, Some(&panel.query));
        panel.search.remove(&panel.query);
        panel.query = input;
        panel.query_tag = query_tag;
        panel.view.set_query(String::new());
    });
}

fn refresh_visible_history(session: u32, message: u64) {
    let tag = PANEL.with_borrow(|slot| {
        let panel = slot.as_ref().filter(|panel| panel.history.pin() == HistoryPin::Active(session))?;
        panel.view.message.is_none_or(|selected| selected == message).then_some(panel.tag)
    });
    if let Some(tag) = tag { update_view(tag, false, |_| {}); }
}

async fn refresh_view(tag: u32) {
    let request = PANEL.with_borrow_mut(|slot| {
        let panel = slot.as_mut().filter(|panel| panel.tag == tag && panel.pending && !panel.refreshing)?;
        panel.refreshing = true;
        Some((panel.history.pin(), panel.force_verify))
    });
    let Some((pin, force)) = request else { return; };
    if !verify_panel(tag, pin, force).await { return; }
    let Some(scope) = pin.scope() else { return; };
    let current_view = PANEL.with_borrow(|slot| {
        let panel = slot.as_ref().filter(|panel| panel.tag == tag && panel.history.pin() == pin)?;
        Some((panel.view.clone(), history_rows(&panel.history)?, panel.history.allows_sources()))
    });
    let Some((mut view, rows, allow_sources)) = current_view else { return; };
    let Ok(updated) = results(tag, &rows, matches!(pin, HistoryPin::Saved(_)), allow_sources, scope, &mut view) else {
        close_view();
        return toast("Impossible d’actualiser le journal.");
    };
    if !panel_current(tag, pin) { return; }
    PANEL.with_borrow_mut(|slot| {
        if let Some(panel) = slot.as_mut().filter(|panel| panel.tag == tag) {
            if panel.displayed_kind != view.kind {
                for ((_, kind, title), node) in KINDS.into_iter().zip(&panel.kinds) {
                    if (kind == panel.displayed_kind) != (kind == view.kind) {
                        let _ = node.update(&button_style(title, ButtonStyle::Pill, view.kind == kind));
                    }
                }
                panel.displayed_kind = view.kind;
            }
            panel.root.insert(&updated.root, Some(&panel.results.root));
            panel.root.remove(&panel.results.root);
            panel.results = updated;
            panel.view = view;
            panel.pending = false;
            panel.refreshing = false;
            panel.force_verify = false;
        }
    });
}

fn choice(label: &str) -> Choice { Choice { label: label.to_owned(), icon: None, danger: false } }

fn already_following(selected: Selected) -> bool {
    current(None).is_some_and(|(_, scope)| scope.accepts(selected.selection))
        && SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| session.journal.contains(selected.selection.message)))
}

fn tracking_room() -> bool {
    SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| session.anchors.is_some()))
}

fn new_session(token: u32, scope: Scope, capture: Rc<str>, limit: CacheLimit) -> Option<Session> {
    let filter = Filter { channel: Some(scope.channel), guild: None, author: None };
    let edits = enabled(EDITS);
    let mut subscriptions = Vec::new();
    if enabled(DELETES) {
        subscriptions.extend([Gateway::MessageDelete, Gateway::MessageDeleteBulk].into_iter()
            .filter_map(|event| subscribe(token, event.name(), filter).ok()));
    }
    let requested = Indexing::requested();
    let mut indexing = Indexing::default();
    let watch_metadata = !subscriptions.is_empty() && (requested.mentions || requested.media);
    if (edits || watch_metadata) && let Ok(update) = subscribe(token, Gateway::MessageUpdate.name(), filter) {
        subscriptions.push(update);
        indexing = requested;
    }
    let at = now();
    (!subscriptions.is_empty()).then(|| Session {
        token, scope, capture, journal: Journal::new(at, limit), anchors: None, inline: false, indexing,
        verified_at: at, _subscriptions: subscriptions,
    })
}

fn ensure_decoration(token: u32) -> Result<(), UiError> {
    if DRAWING.with_borrow(Option::is_none) {
        let drawing = decorate(token, Decoration::MessageContent.name(), 0)?;
        DRAWING.set(Some(drawing));
    }
    Ok(())
}

fn redraw(id: Option<u64>) {
    DRAWING.with_borrow(|slot| {
        if let Some(drawing) = slot { drawing.invalidate(id); }
    });
}

fn set_inline(token: u32, enabled: bool) {
    if enabled && ensure_decoration(token).is_err() {
        toast("Ce client ne fournit pas l’affichage sous les messages à Sunbird.");
        return;
    }
    let (keep_drawing, affected) = SESSION.with_borrow_mut(|slot| {
        let Some(session) = slot.as_mut().filter(|session| session.token == token) else { return (false, Vec::new()); };
        session.inline = enabled;
        (enabled || session.anchors.is_some(), session.journal.inline_ids())
    });
    if keep_drawing {
        for id in affected { redraw(Some(id)); }
    } else { DRAWING.take(); }
}

async fn change_inline() {
    let Some((token, scope)) = current(None) else { return; };
    if enabled(INLINE_EDITS) {
        let verified = live_room_is_verified(token, scope).await;
        if current(Some(token)) != Some((token, scope)) { return; }
        if !verified { return stop(); }
        mark_verified(token);
    }
    set_inline(token, enabled(INLINE_EDITS));
}

async fn track_room() {
    if current(None).is_some() && tracking_room() { return show(None).await; }
    if CONSENT.get().is_some() { return; }
    if !enabled(EDITS) && !enabled(DELETES) { return toast("Active le suivi des modifications ou des suppressions."); }
    let Some(limit) = cache_limit() else { return toast("Sélectionne un nombre de messages suivis dans les réglages."); };
    let Some((owner, place)) = foreground() else { return toast("Ouvre un salon textuel ou une conversation privée autorisée."); };
    let Some(channel) = place.channel else { return toast("Ouvre un salon textuel ou une conversation privée autorisée."); };
    let Some(ticket) = next_tag() else { return; };
    let consent = Consent { ticket, message: None };
    CONSENT.set(Some(consent));
    let scope = verify_room(owner, channel, place.guild).await;
    if CONSENT.get() != Some(consent) { return; }
    let Some(scope) = scope else {
        CONSENT.set(None);
        return toast("Le salon actif n’a pas pu être vérifié.");
    };
    let Some(policy) = CapturePolicy::for_account(owner) else {
        CONSENT.set(None);
        return toast("Impossible de lire les listes de capture du journal.");
    };
    let room = capture_room_is_verified(scope, &policy.encoded).await;
    if CONSENT.get() != Some(consent) { return; }
    if !scope.current() || !policy.current() {
        CONSENT.set(None);
        return;
    }
    if !room {
        CONSENT.set(None);
        return toast("Ce salon, sa catégorie ou son serveur est exclu ou indisponible.");
    }
    let place = if scope.guild.is_none() { "cette conversation privée" } else { "le salon actif" };
    let disclosure = format!(
        "Suivre jusqu’à {} messages affichés dans {place} ? Les extraits filtrés restent en mémoire pendant la session.",
        limit.capacity()
    );
    let answer = choose(Some(TITLE.to_owned()), Some(disclosure),
        vec![choice("Démarrer le suivi"), choice("Annuler")]).await;
    if CONSENT.get() != Some(consent) { return; }
    if answer != Some(0) || !scope.current() {
        CONSENT.set(None);
        return;
    }
    let room = capture_room_is_verified(scope, &policy.encoded).await;
    if CONSENT.get() != Some(consent) { return; }
    CONSENT.set(None);
    if !room || !scope.current() || !policy.current() || cache_limit() != Some(limit) { return; }

    let existing = current(None);
    if existing.is_some() && !SESSION.with_borrow(|slot| {
        slot.as_ref().is_some_and(|session| {
            session.scope == scope && session.capture == policy.encoded && session.journal.cache_limit() == limit
        })
    }) {
        stop();
        return toast("Les réglages du journal ont changé. Relance le suivi.");
    }
    let initial = if existing.is_none() {
        let Some(session) = new_session(ticket, scope, Rc::clone(&policy.encoded), limit) else {
            return toast("Ce client ne fournit pas le suivi des messages à Sunbird.");
        };
        Some(session)
    } else { None };
    let token = existing.map_or(ticket, |(token, _)| token);
    if ensure_decoration(token).is_err() {
        return toast("Ce client ne fournit pas le suivi des messages affichés à Sunbird.");
    }
    if let Some(session) = initial {
        SESSION.set(Some(session));
        defer(WATCH, u64::from(token));
    }
    SESSION.with_borrow_mut(|slot| {
        if let Some(session) = slot.as_mut().filter(|session| {
            session.token == token && session.scope == scope && session.capture == policy.encoded
        }) {
            session.anchors = Some(Anchors::new(session.journal.cache_limit()));
        }
    });
    mark_verified(token);
    if enabled(INLINE_EDITS) { set_inline(token, true); }
    redraw(None);
    toast("Le suivi des messages affichés est actif dans cette conversation.");
}

async fn capture_round(token: u32, scope: Scope, batch: &[u64]) -> Option<Vec<u64>> {
    let (indexing, capture) = SESSION.with_borrow(|slot| {
        slot.as_ref().filter(|session| session.token == token && session.scope == scope)
            .map(|session| (session.indexing, Rc::clone(&session.capture)))
    })?;
    let result = read_anchors(scope, batch, indexing, &capture).await;
    if current(Some(token)) != Some((token, scope)) { return None; }
    let rows = match result {
        Ok(rows) => { mark_verified(token); rows }
        Err(AnchorFailure::RoomUnverified) => { stop(); return None; }
        Err(AnchorFailure::QueryFailed) => return Some(Vec::new()),
    };
    let at = now();
    let accepted = SESSION.with_borrow_mut(|slot| {
        let Some(session) = slot.as_mut().filter(|session| session.token == token) else { return Vec::new(); };
        let Some(anchors) = session.anchors.as_ref() else { return Vec::new(); };
        rows.into_iter().filter_map(|(id, author, version)| {
            (anchors.allows(id) && session.journal.remember_rendered(id, author, version, at)).then_some(id)
        }).collect()
    });
    invalidate_history(token, None);
    Some(accepted)
}

fn eligible_anchors(token: u32, batch: &[u64]) -> Vec<u64> {
    SESSION.with_borrow(|slot| {
        let Some(session) = slot.as_ref().filter(|session| session.token == token) else { return Vec::new(); };
        let Some(anchors) = session.anchors.as_ref() else { return Vec::new(); };
        batch.iter().copied().filter(|id| anchors.allows(*id) && session.journal.wants_render(*id)).collect()
    })
}

async fn capture_anchors(token: u32) {
    let Some((_, scope)) = current(Some(token)) else { return; };
    let batch = SESSION.with_borrow_mut(|slot| slot.as_mut()?.anchors.as_mut()?.take());
    let Some(batch) = batch else { return; };
    let batch = eligible_anchors(token, &batch);
    let mut accepted = if batch.is_empty() { Vec::new() } else {
        let Some(accepted) = capture_round(token, scope, &batch).await else { return; };
        accepted
    };
    if accepted.len() != batch.len() {
        // A draw can precede the corresponding cache row. Retry this batch's
        // attested IDs once without asking Discord to render arbitrary IDs.
        sleep(125).await;
        if current(Some(token)) != Some((token, scope)) { return; }
        let remaining = eligible_anchors(token, &batch);
        if !remaining.is_empty() {
            let Some(recovered) = capture_round(token, scope, &remaining).await else { return; };
            accepted.extend(recovered);
        }
    }
    let at = now();
    let more = SESSION.with_borrow_mut(|slot| {
        slot.as_mut().filter(|session| session.token == token)
            .and_then(|session| session.anchors.as_mut()).is_some_and(|anchors| anchors.finish(&accepted, at))
    });
    if more { defer(CAPTURE, u64::from(token)); }
}

fn can_exclude(selected: Selected) -> bool {
    current(None).is_some_and(|(_, scope)| scope.accepts(selected.selection))
        && SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| {
            session.journal.can_exclude(selected.selection.message, session.anchors.is_some())
        }))
}

async fn follow(message: &Message, selected: Selected) {
    if already_following(selected) {
        let at = now();
        let token = SESSION.with_borrow_mut(|slot| {
            let session = slot.as_mut()?;
            session.journal.pin_rendered(selected.selection.message, at);
            Some(session.token)
        });
        if let Some(token) = token { invalidate_history(token, None); }
        return show(Some(selected.selection.message)).await;
    }
    if CONSENT.get().is_some() { return; }
    if !enabled(EDITS) && !enabled(DELETES) { return toast("Active le suivi des modifications ou des suppressions."); }
    let Some(limit) = cache_limit() else { return toast("Sélectionne un nombre de messages suivis dans les réglages."); };
    if SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| !session.journal.has_capacity())) {
        return toast("Le journal a atteint sa limite de suivi dans ce salon.");
    }
    let Some(ticket) = next_tag() else { return; };
    let consent = Consent { ticket, message: Some(selected.selection.message) };
    CONSENT.set(Some(consent));
    let room = verify_room(selected.selection.account, selected.selection.channel, selected.selection.guild).await;
    if CONSENT.get() != Some(consent) { return; }
    let Some(scope) = room.filter(|scope| scope.current()) else {
        CONSENT.set(None);
        return toast("La conversation de ce message n’a pas pu être vérifiée.");
    };
    let Some(policy) = CapturePolicy::for_account(scope.owner) else {
        CONSENT.set(None);
        return toast("Impossible de lire les listes de capture du journal.");
    };
    let allowed = policy.accepts(scope, selected.author) && capture_room_is_verified(scope, &policy.encoded).await;
    if CONSENT.get() != Some(consent) { return; }
    if !scope.current() || !policy.current() {
        CONSENT.set(None);
        return;
    }
    if !allowed {
        CONSENT.set(None);
        return toast("Ce message est exclu par les listes de capture du journal.");
    }
    let visible = (eligible(message) == Some(selected)).then(|| visible_version(message)).flatten();
    let Some(visible) = visible else {
        CONSENT.set(None);
        return;
    };
    let disclosure = if scope.guild.is_none() {
        "Suivre ce message dans cette conversation privée pendant 30 minutes au maximum ? Les extraits filtrés restent en mémoire."
    } else {
        "Suivre ce message dans le salon actif pendant 30 minutes au maximum ? Les extraits filtrés restent en mémoire."
    };
    let choice = choose(Some(TITLE.to_owned()), Some(disclosure.to_owned()),
        vec![choice("Suivre le message"), choice("Annuler")]).await;
    if CONSENT.get() != Some(consent) { return; }
    if choice != Some(0) || eligible(message) != Some(selected) || visible_version(message).as_ref() != Some(&visible) {
        CONSENT.set(None);
        return;
    }
    if !scope.current() || !policy.current() {
        CONSENT.set(None);
        return;
    }
    let verified = read(scope, selected.selection.message, selected.author, Indexing::requested(), &policy.encoded).await;
    if CONSENT.get() != Some(consent) { return; }
    CONSENT.set(None);
    if eligible(message) != Some(selected) || !scope.current() || !policy.current() || cache_limit() != Some(limit)
        || visible_version(message).as_ref() != Some(&visible)
    {
        return;
    }
    let Witness::Verified(mut cached) = verified else { return toast("Ce message n’a pas pu être vérifié dans le cache."); };
    if cached.edited != visible.edited { return toast("Le message a changé. Rouvre son menu pour le suivre."); }
    let same_excerpt = cached.excerpt == visible.excerpt;
    if !same_excerpt {
        cached.excerpt = None;
        cached.mention = None;
        cached.media = None;
    }
    if !same_excerpt || cached.has_link != visible.has_link { cached.has_link = None; }
    if current(None).is_none() {
        let Some(session) = new_session(ticket, scope, Rc::clone(&policy.encoded), limit) else {
            return toast("Ce client ne fournit pas le suivi des messages à Sunbird.");
        };
        SESSION.set(Some(session));
        if enabled(INLINE_EDITS) { set_inline(ticket, true); }
        defer(WATCH, u64::from(ticket));
    }
    let at = now();
    let added = SESSION.with_borrow_mut(|slot| {
        let session = slot.as_mut().filter(|session| {
            session.scope == scope && session.capture == policy.encoded && session.journal.cache_limit() == limit
        })?;
        if !session.indexing.mentions { cached.mention = None; }
        if !session.indexing.media { cached.media = None; }
        session.journal.follow(selected.selection.message, selected.author, cached, at).then_some(session.token)
    });
    if let Some(token) = added {
        invalidate_history(token, None);
        show(Some(selected.selection.message)).await;
    }
}

fn dispatch_revision(payload: &Payload, at: u64) -> Option<Revision> {
    Revision::parse(&payload.json().get("edited_timestamp")?.text()?, at)
}

async fn observe(tag: u32, scope: Scope, message: u64, author_hint: Option<u64>, edited: Option<Revision>, at: u64) {
    if current(Some(tag)) != Some((tag, scope)) { return; }
    let reservation = SESSION.with_borrow_mut(|slot| {
        let session = slot.as_mut()?;
        let author = session.journal.author(message)?;
        if author_hint.is_some_and(|provided| provided != author) { return None; }
        let indexing = if edited.is_some() { session.indexing } else { Indexing::default() };
        session.journal.begin(message, edited).map(|token| (author, token, indexing, Rc::clone(&session.capture)))
    });
    let Some((author, revision, indexing, capture)) = reservation else { return; };
    let pending = || current(Some(tag)) == Some((tag, scope))
        && SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| session.journal.pending(message, revision)));
    let mut witness = read(scope, message, author, indexing, &capture).await;
    if !pending() { return; }
    let confirms = |witness: &Witness| match (witness, edited) {
        (Witness::Absent, None) => true,
        (Witness::Verified(version), Some(edit)) => version.edited == Some(edit),
        _ => false,
    };
    if !confirms(&witness) && !matches!(witness, Witness::Invalid | Witness::Unverified) {
        sleep(125).await;
        if !pending() { return; }
        witness = read(scope, message, author, indexing, &capture).await;
        if !pending() { return; }
    }
    if matches!(witness, Witness::Unverified) { return stop(); }
    if !matches!(witness, Witness::Retry) { mark_verified(tag); }
    let invalid = matches!(witness, Witness::Invalid);
    let record_edit = enabled(EDITS) && (author != scope.owner || !enabled(IGNORE_SELF_EDITS));
    let changed = SESSION.with_borrow_mut(|slot| {
        let Some(active) = slot.as_mut().filter(|active| active.token == tag) else { return false; };
        if invalid {
            active.journal.forget(message);
            true
        } else if edited.is_some() {
            let verified = match witness { Witness::Verified(version) => Some(version), _ => None };
            active.journal.finish_edit(message, revision, verified, record_edit)
        } else {
            active.journal.finish_removal(message, revision, matches!(witness, Witness::Absent), at)
        }
    });
    if invalid { close_view(); }
    invalidate_history(tag, changed.then_some(message));
    if changed && !invalid { refresh_visible_history(tag, message); }
}

fn setting(key: &str, title: &str, kind: SettingKind) -> Spec {
    Spec { key: key.to_owned(), title: title.to_owned(), description: None, kind }
}

fn switch(key: &str, title: &str, default: bool) -> Spec {
    setting(key, title, SettingKind::Switch(SwitchSpec { default, holds: None }))
}

fn page_length() -> usize {
    if let Value::Text(value) = get(PAGE_LENGTH)
        && let Ok(size) = value.parse::<usize>()
        && PAGE_LENGTHS.contains(&size)
    {
        return size;
    }
    PAGE_LENGTHS[0]
}

fn page_length_setting() -> Spec {
    setting(PAGE_LENGTH, "Événements par page dans le journal", SettingKind::Select(Select {
        options: PAGE_LENGTHS.into_iter().map(|size| SettingChoice {
            value: size.to_string(), label: size.to_string(),
        }).collect(),
        default: PAGE_LENGTHS[0].to_string(),
    }))
}

fn cache_limit() -> Option<CacheLimit> {
    let Value::Text(value) = get(CACHE_LIMIT) else { return None; };
    CacheLimit::from_setting(&value)
}

fn cache_limit_setting() -> Spec {
    setting(CACHE_LIMIT, "Messages suivis en mémoire", SettingKind::Select(Select {
        options: CacheLimit::VALUES.into_iter().map(|limit| SettingChoice {
            value: limit.as_setting().to_owned(), label: limit.as_setting().to_owned(),
        }).collect(),
        default: CacheLimit::DEFAULT.as_setting().to_owned(),
    }))
}

struct MidnightcordMessageLogger;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Historique local des modifications et suppressions des messages choisis ou affichés dans le salon actif.",
    author: "Midnightcord",
    version: "0.1.4",
)]
impl Plugin for MidnightcordMessageLogger {
    async fn init() -> Result<(), String> {
        FILTER.set(Some(Excerpts::new().map_err(|_| "Impossible d’initialiser le filtre de texte.".to_owned())?));
        define(&[
            switch(EDITS, "Suivre les modifications", true),
            switch(DELETES, "Suivre les suppressions", true),
            switch(IGNORE_BOTS, "Ignorer les messages des bots", true),
            switch(IGNORE_SELF, "Ignorer mes messages", false),
            switch(IGNORE_SELF_EDITS, "Ignorer mes propres modifications", false),
            switch(ALLOW_PRIVATE, "Autoriser le journal dans mes messages privés", false),
            switch(INLINE_EDITS, "Afficher les anciennes versions sous les messages", false),
            switch(SHOW_DIFFS, "Afficher les différences des modifications", false),
            switch(DETECT_MENTIONS, "Repérer les mentions supprimées", false),
            switch(INDEX_MEDIA, "Filtrer par type de pièce jointe ou d’aperçu", false),
            switch(SORT_NEWEST, "Afficher les événements les plus récents d’abord", true),
            page_length_setting(),
            cache_limit_setting(),
            setting(EDIT_EXCLUSIONS, "Exclusions et autorisations du journal", SettingKind::Button(None)),
            retention_setting(),
            setting(SAVE_ARCHIVE, "Enregistrer une copie du journal", SettingKind::Button(None)),
            setting(OPEN_ARCHIVE, "Ouvrir l’historique sauvegardé", SettingKind::Button(None)),
            setting(EXPORT_ARCHIVE, "Copier l’historique sauvegardé en JSON", SettingKind::Button(None)),
            setting(IMPORT_ARCHIVE, "Importer une copie JSON", SettingKind::Button(None)),
            setting(ERASE_ARCHIVE, "Effacer la copie du journal", SettingKind::Button(None)),
            setting(TRACK_ROOM, "Suivre les messages visibles de ce salon", SettingKind::Button(None)),
            setting(OPEN, "Ouvrir le journal des messages", SettingKind::Button(None)),
            setting(CLEAR, "Arrêter et effacer le journal", SettingKind::Button(None)),
        ]);
        let actions = [(MENU, "Suivre ce message ou ouvrir le journal"), (REMOVE, "Exclure ce message du journal")].into_iter()
            .map(|(tag, title)| add_message_action(tag, &MenuAction {
                row: choice(title), priority: 0, conditional: true, children: Vec::new(),
            }).map_err(|error| error.name().to_owned()))
            .collect::<Result<Vec<_>, _>>()?;
        MENU_ACTIONS.set(actions);
        Ok(())
    }

    async fn setting_changed(key: String, _value: Value) {
        match key.as_str() {
            INLINE_EDITS => change_inline().await,
            ARCHIVE_DURATION => ARCHIVE_REQUEST.set(None),
            SHOW_DIFFS | PAGE_LENGTH | SORT_NEWEST => {
                let tag = PANEL.with_borrow(|slot| slot.as_ref().map(|panel| panel.tag));
                if let Some(tag) = tag {
                    update_view(tag, false, |panel| {
                        if key == SORT_NEWEST { panel.view.newest = enabled(SORT_NEWEST); }
                        if key != SHOW_DIFFS { panel.view.page = 0; }
                    });
                }
            }
            _ => stop(),
        }
    }

    async fn setting_pressed(key: String) {
        match key.as_str() {
            OPEN => show(None).await,
            TRACK_ROOM => track_room().await,
            EDIT_EXCLUSIONS => open_exclusions(),
            SAVE_ARCHIVE => save_archive(None).await,
            OPEN_ARCHIVE => open_archive().await,
            EXPORT_ARCHIVE => export_archive(None).await,
            IMPORT_ARCHIVE => open_import().await,
            ERASE_ARCHIVE => erase_archive(None).await,
            CLEAR => stop(),
            _ => {}
        }
    }

    async fn account_switched(account: u64) {
        EXPECTED.set(Some(account));
        stop();
        close_exclusions();
        reset_archive_expiry(account);
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        let Some(selected) = eligible(message) else { return false; };
        match tag {
            MENU => enabled(EDITS) || enabled(DELETES),
            REMOVE => can_exclude(selected),
            _ => false,
        }
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if child.is_some() { return; }
        let Some(selected) = eligible(message) else { return; };
        match tag {
            MENU => follow(message, selected).await,
            REMOVE if can_exclude(selected) => {
                let removed = SESSION.with_borrow_mut(|slot| {
                    let session = slot.as_mut()?;
                    session.journal.exclude(selected.selection.message).then_some(session.token)
                });
                let Some(token) = removed else { return toast("Le journal de ce salon a atteint sa limite d’exclusions."); };
                if CONSENT.get().is_some_and(|consent| consent.message == Some(selected.selection.message)) {
                    CONSENT.set(None);
                }
                close_view();
                invalidate_history(token, Some(selected.selection.message));
                toast("L’historique de ce message a été effacé.");
            }
            _ => {}
        }
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if id < 10_000_000_000_000_000 { return None; }
        let at = now();
        let (scope, wants_anchor, lines) = SESSION.try_with(|slot| {
            let slot = slot.try_borrow().ok()?;
            let session = slot.as_ref().filter(|session| session.token == tag && session.journal.current(at))?;
            let wants_anchor = session.anchors.as_ref().is_some_and(|anchors| anchors.allows(id)) && session.journal.wants_render(id);
            let lines = if session.inline && inline_fresh(session, at) {
                session.journal.inline_versions(id).into_iter().map(str::to_owned).collect::<Vec<_>>()
            } else { Vec::new() };
            (wants_anchor || !lines.is_empty()).then_some((session.scope, wants_anchor, lines))
        }).ok().flatten()?;
        if !scope.current() { return None; }
        if wants_anchor {
            let scheduled = SESSION.try_with(|slot| {
                let mut slot = slot.try_borrow_mut().ok()?;
                let session = slot.as_mut().filter(|session| session.token == tag && session.scope == scope)?;
                Some(session.anchors.as_mut()?.offer(id, at))
            }).ok().flatten().unwrap_or(false);
            if scheduled { defer(CAPTURE, u64::from(tag)); }
        }
        let pieces = lines.into_iter().map(|line| Piece {
            text: format!("\nAvant · {line}"), color: None, icons: Vec::new(),
        }).collect::<Vec<_>>();
        (!pieces.is_empty()).then_some(Rendered { pieces, tint: None })
    }

    async fn deferred(tag: u32, id: u64) {
        let Ok(token) = u32::try_from(id) else { return; };
        if tag == CAPTURE { return capture_anchors(token).await; }
        if tag == ARCHIVE_WATCH { return watch_archive(token).await; }
        if tag == ARCHIVE_EXPIRY { return watch_archive_expiry().await; }
        if tag == IMPORT_WATCH { return watch_import(token).await; }
        if tag == EXCLUSIONS_WATCH { return watch_exclusions(token).await; }
        if tag == FILTER_VIEW {
            sleep(80).await;
            return refresh_view(token).await;
        }
        if tag != WATCH || current(Some(token)).is_none() { return; }
        sleep(1_000).await;
        let Some((_, scope)) = current(Some(token)) else { return; };
        let at = now();
        let panel = PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|panel| panel.history.pin() == HistoryPin::Active(token)));
        let recheck = SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| {
            (panel || session.inline) && at.saturating_sub(session.verified_at) >= VERIFY_INTERVAL
        }));
        if recheck {
            let verified = live_room_is_verified(token, scope).await;
            if current(Some(token)).is_none() { return; }
            if !verified { return stop(); }
            mark_verified(token);
        }
        // Recover work if the host could not accept an earlier defer.
        capture_anchors(token).await;
        let waiting_view = PANEL.with_borrow(|slot| {
            let panel = slot.as_ref().filter(|panel| panel.history.pin() == HistoryPin::Active(token) && panel.pending && !panel.refreshing)?;
            Some(panel.tag)
        });
        if let Some(tag) = waiting_view { refresh_view(tag).await; }
        if current(Some(token)).is_some() { defer(WATCH, id); }
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        let Some((_, scope)) = current(Some(tag)) else { return; };
        if payload.channel() != Some(scope.channel) || payload.guild().is_some_and(|guild| Some(guild) != scope.guild) { return; }
        let event = payload.event();
        let at = now();
        if event == Gateway::MessageDeleteBulk.name() && enabled(DELETES) {
            let Some(ids) = payload.json().get("ids").filter(|ids| ids.kind() == JsonKind::Array) else { return; };
            for message in ids.items().into_iter().take(100).filter_map(|id| id.text()?.parse::<u64>().ok()) {
                observe(tag, scope, message, None, None, at).await;
            }
        } else if let Some(message) = payload.id() {
            if event == Gateway::MessageUpdate.name() {
                if let Some(edited) = dispatch_revision(payload, at) {
                    observe(tag, scope, message, payload.author(), Some(edited), at).await;
                } else {
                    SESSION.with_borrow_mut(|slot| {
                        let Some(session) = slot.as_mut().filter(|session| session.token == tag) else { return; };
                        let author = session.journal.author(message);
                        if payload.author().is_none_or(|hint| author == Some(hint)) {
                            if session.indexing.mentions { session.journal.invalidate_mention(message); }
                            if session.indexing.media { session.journal.invalidate_media(message); }
                        }
                    });
                }
            } else if event == Gateway::MessageDelete.name() && enabled(DELETES) {
                observe(tag, scope, message, None, None, at).await;
            }
        }
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        if exclusion_event(tag, &event) { return; }
        if import_event(tag, &event).await { return; }
        if matches!(&event, UiEvent::Press) {
            let source = PANEL.with_borrow(|slot| {
                let panel = slot.as_ref().filter(|panel| !panel.pending && !panel.refreshing)?;
                let entry = panel.results.sources.as_ref()?.selection(tag)?;
                Some((panel.tag, panel.history.pin(), entry))
            });
            if let Some((base, pin, entry)) = source {
                return open_displayed_source(base, pin, tag, entry).await;
            }
            let copy = PANEL.with_borrow(|slot| {
                let panel = slot.as_ref().filter(|panel| !panel.pending && !panel.refreshing)?;
                let (kind, entry) = panel.results.copy.as_ref()?.selection(tag)?;
                Some((panel.tag, panel.history.pin(), kind, entry.clone()))
            });
            if let Some((base, pin, kind, entry)) = copy {
                return copy_displayed_value(base, pin, tag, kind, entry).await;
            }
            let origin = PANEL.with_borrow(|slot| {
                let panel = slot.as_ref().filter(|panel| !panel.pending && !panel.refreshing)?;
                let selection = panel.results.erase.as_ref()?.selection(tag)?;
                Some((panel.tag, panel.history.pin(), selection))
            });
            if let Some((base, pin, (messages, expected))) = origin {
                return erase_displayed_history(base, pin, tag, messages, expected).await;
            }
            let origin = PANEL.with_borrow(|slot| {
                let panel = slot.as_ref().filter(|panel| !panel.pending && !panel.refreshing)?;
                let HistoryPin::Active(token) = panel.history.pin() else { return None; };
                (panel.results.filtered_copy == Some(tag)).then_some((panel.tag, token))
            });
            if let Some((base, token)) = origin { return copy_filtered_history(base, token, tag).await; }
        }
        let selected = PANEL.with_borrow(|slot| {
            let panel = slot.as_ref()?;
            let offset = if tag == panel.query_tag {
                QUERY_FIELD
            } else {
                tag.checked_sub(panel.tag).filter(|offset| *offset < TAG_STRIDE && *offset != QUERY_FIELD)?
            };
            Some((offset, panel.history.pin(), panel.tag))
        });
        let Some((offset, pin, base)) = selected else { return; };
        if !panel_current(base, pin) { return; }
        match event {
            UiEvent::Dismissed if offset == 0 => close_view(),
            UiEvent::Input(value) | UiEvent::Submit(value) if offset == QUERY_FIELD => {
                update_view(base, false, |panel| panel.view.set_query(value));
            }
            UiEvent::Press => match offset {
                STOP if matches!(pin, HistoryPin::Saved(_)) => close_view(),
                STOP => stop(),
                SAVE_BUTTON if matches!(pin, HistoryPin::Active(_)) => save_archive(Some(base)).await,
                EXPORT_BUTTON if matches!(pin, HistoryPin::Saved(_)) => export_archive(Some(base)).await,
                ERASE_BUTTON if matches!(pin, HistoryPin::Saved(_)) => erase_archive(Some(base)).await,
                REFRESH => update_view(base, true, |_| {}),
                NEXT_PAGE => update_view(base, false, |panel| panel.view.page = panel.view.page.saturating_add(1)),
                PREVIOUS => update_view(base, false, |panel| panel.view.page = panel.view.page.saturating_sub(1)),
                SHOW_ALL => update_view(base, false, |panel| { panel.view.message = None; panel.view.page = 0; }),
                QUERY_CLEAR => clear_search(base),
                SORT => update_view(base, false, |panel| { panel.view.newest = !panel.view.newest; panel.view.page = 0; }),
                offset => {
                    if let Some((_, kind, _)) = KINDS.into_iter().find(|(kind_tag, _, _)| *kind_tag == offset) {
                        update_view(base, false, |panel| { panel.view.kind = kind; panel.view.page = 0; });
                    }
                }
            },
            _ => {}
        }
    }
}
