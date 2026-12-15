/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell as LocalCell, RefCell};

use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, now, sleep},
    json::{Kind as JsonKind, Value as JsonValue},
    settings::{Kind as SettingKind, Spec, SwitchSpec, Value, define, get},
    stores::{Cell, sql},
    types::Place,
    ui::{
        Action, Align, Button, ButtonStyle, Choice, Component, Decorator, Dialog, DialogSize, MenuAction,
        Mounted, Node, Rendered, Scroll, Space, Stack, Text, TextStyle, UiError, add_message_action,
        choose, current_place, decorate, open_dialog, toast,
    },
};
use sunbird_sdk::{Decoration, Event as Gateway};

use crate::{
    anchors::Anchors,
    excerpt::Excerpts,
    journal::{Entry, Journal, Kind, Revision, Version},
    message_menu_scope::Selection,
    timestamp::current_civil_time,
};

const OPEN: &str = "openMessageLogger";
const TRACK_ROOM: &str = "trackMessageLoggerRoom";
const CLEAR: &str = "clearMessageLogger";
const EDITS: &str = "messageLoggerLogEdits";
const DELETES: &str = "messageLoggerLogDeletes";
const IGNORE_BOTS: &str = "messageLoggerIgnoreBots";
const IGNORE_SELF: &str = "messageLoggerIgnoreSelf";
const TITLE: &str = "Journal des messages";
const MENU: u32 = 1;
const REMOVE: u32 = 2;
const WATCH: u32 = u32::MAX;
const CAPTURE: u32 = u32::MAX - 1;
const REFRESH: u32 = 1;
const STOP: u32 = 2;
const NEXT_PAGE: u32 = 3;
const PREVIOUS: u32 = 4;
const SHOW_ALL: u32 = 5;
const PAGE_SIZE: usize = 6;
const VERIFY_INTERVAL: u64 = 5_000;
const ROOM: &str = concat!(
    "WITH active AS (",
    include_str!("../../typing-indicator/src/foreground.sql"),
    include_str!("../../event-logs/src/verify-active.sql"),
);
const VERIFY_SCOPE: &str = concat!(include_str!("scope.sql"), "SELECT 1 FROM scope");
const WITNESS: &str = concat!(
    include_str!("scope.sql"), include_str!("witness.sql"),
    include_str!("verified-message.sql"), include_str!("witness-result.sql"),
);
const ANCHORS: &str = concat!(
    include_str!("scope.sql"), include_str!("rendered-anchors.sql"),
    include_str!("verified-message.sql"), include_str!("rendered-anchors-result.sql"),
);

#[derive(Clone, Copy, PartialEq, Eq)]
struct Scope {
    owner: u64,
    channel: u64,
    guild: u64,
}

impl Scope {
    fn current(self) -> bool {
        foreground().is_some_and(|(owner, place)| {
            owner == self.owner && place.channel == Some(self.channel) && place.guild.is_none_or(|guild| guild == self.guild)
        })
    }

    fn accepts(self, selection: Selection) -> bool {
        selection.account == self.owner && selection.channel == self.channel
            && selection.guild.is_none_or(|guild| guild == self.guild)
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
    journal: Journal,
    anchors: Option<Anchors>,
    _subscriptions: Vec<Subscription>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Consent {
    ticket: u32,
    message: Option<u64>,
}

struct Panel {
    tag: u32,
    session: u32,
    page: usize,
    message: Option<u64>,
    verified_at: u64,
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
    static MENU_ACTIONS: RefCell<Vec<Action>> = const { RefCell::new(Vec::new()) };
}

fn next_tag() -> Option<u32> {
    let current = NEXT.get();
    NEXT.set(current.checked_add(8).filter(|tag| *tag < CAPTURE)?);
    Some(current)
}

fn enabled(key: &str) -> bool { matches!(get(key), Value::Switch(true)) }

fn foreground() -> Option<(u64, Place)> {
    let owner = current_user().filter(|&owner| owner != 0)?;
    if EXPECTED.get().is_some_and(|expected| expected != owner) { return None; }
    let place = current_place();
    (current_user() == Some(owner)).then_some((owner, place))
}

fn close_view() {
    VIEW_REQUEST.set(None);
    PANEL.take();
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

fn excerpt(content: &str) -> Option<String> {
    FILTER.with_borrow(|filter| filter.as_ref()?.prepare(content))
}

fn visible_version(message: &Message) -> Option<Version> {
    let edit = match message.json().get("edited_timestamp") {
        Some(value) if value.kind() != JsonKind::Null => Some(Revision::parse(&value.text()?, now())?),
        _ => None,
    };
    Some(Version { edited: edit, excerpt: message.content().and_then(|value| excerpt(&value)) })
}

async fn verify_room(owner: u64, channel: u64, guild: Option<u64>) -> Option<Scope> {
    let result = sql(ROOM.to_owned(), vec![owner.to_string(), channel.to_string()]).await.ok()?;
    let [row] = result.rows.as_slice() else { return None; };
    let [Cell::Text(cached_guild)] = row.as_slice() else { return None; };
    let id = cached_guild.parse::<u64>().ok().filter(|&id| id != 0 && id.to_string() == *cached_guild)?;
    let scope = Scope { owner, channel, guild: id };
    (guild.is_none_or(|guild| guild == id) && scope.current()).then_some(scope)
}

fn decode_version(edited: &Cell, content: &Cell, observed_at: u64) -> Option<Version> {
    let edited = match edited {
        Cell::Null => None,
        Cell::Text(date) => Some(Revision::parse(date, observed_at)?),
        _ => return None,
    };
    let excerpt = match content {
        Cell::Text(content) => excerpt(content),
        Cell::Null => None,
        _ => return None,
    };
    Some(Version { edited, excerpt })
}

fn id_cell(cell: &Cell) -> Option<u64> {
    let Cell::Text(text) = cell else { return None; };
    let id = text.parse::<u64>().ok()?;
    (id >= 10_000_000_000_000_000 && id.to_string() == *text).then_some(id)
}

async fn read_anchors(scope: Scope, ids: &[u64]) -> Result<Vec<(u64, u64, Version)>, AnchorFailure> {
    let ids_json = ids.iter().map(|id| format!("\"{id}\"")).collect::<Vec<_>>().join(",");
    let result = sql(ANCHORS.to_owned(), vec![
        scope.owner.to_string(), scope.channel.to_string(), scope.guild.to_string(),
        format!("[{ids_json}]"), u8::from(enabled(IGNORE_BOTS)).to_string(), u8::from(enabled(IGNORE_SELF)).to_string(),
    ]).await.map_err(|_| AnchorFailure::QueryFailed)?;
    let (status, candidates) = result.rows.split_first().ok_or(AnchorFailure::RoomUnverified)?;
    if !matches!(status.as_slice(), [Cell::Text(state), Cell::Null, Cell::Null, Cell::Null] if state == "verified")
        || candidates.len() > ids.len()
    {
        return Err(AnchorFailure::RoomUnverified);
    }
    let at = now();
    let mut verified = Vec::new();
    for row in candidates {
        let [message, author, edited, content] = row.as_slice() else { return Err(AnchorFailure::RoomUnverified); };
        let Some(message) = id_cell(message).filter(|message| ids.contains(message)) else {
            return Err(AnchorFailure::RoomUnverified);
        };
        if verified.iter().any(|(id, _, _)| *id == message) { return Err(AnchorFailure::RoomUnverified); }
        let Some(author) = id_cell(author) else { continue; };
        let Some(version) = decode_version(edited, content, at) else { continue; };
        verified.push((message, author, version));
    }
    Ok(verified)
}

async fn read(scope: Scope, message: u64, author: u64) -> Witness {
    let author_text = author.to_string();
    let Ok(result) = sql(WITNESS.to_owned(), vec![
        scope.owner.to_string(), scope.channel.to_string(), scope.guild.to_string(),
        message.to_string(), author_text.clone(),
    ]).await else { return Witness::Retry; };
    let [row] = result.rows.as_slice() else { return Witness::Unverified; };
    match row.as_slice() {
        [Cell::Text(state), Cell::Null, Cell::Null, Cell::Null] => match state.as_str() {
            "absent" => Witness::Absent,
            "invalid" => Witness::Invalid,
            _ => Witness::Unverified,
        },
        [Cell::Text(state), Cell::Text(observed), edited, content] if state == "verified" && observed == &author_text => {
            decode_version(edited, content, now()).map_or(Witness::Invalid, Witness::Verified)
        }
        _ => Witness::Unverified,
    }
}

fn label(tag: u32, text: String, style: TextStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Text(Text { value: text, style, color: None }))
}

fn button(tag: u32, label: &str, style: ButtonStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button { label: label.to_owned(), icon: None, style, active: false, disabled: false }))
}

fn lines(tag: u32, list: &Node, entry: &Entry) -> Result<(), UiError> {
    let at = current_civil_time(entry.at, 0).map(|time| format!("{time} UTC")).unwrap_or_default();
    let summary = match entry.kind {
        Kind::Followed => "Message suivi",
        Kind::Edited => "Message modifié",
        Kind::Deleted => "Message supprimé",
    };
    let row = Node::create(tag, &Component::Column(Stack { gap: Space::Xs, align: Align::Stretch, wrap: false }))?;
    row.insert(&label(tag, format!("{summary} · {at}"), TextStyle::Label)?, None);
    row.insert(&label(tag, format!("Message {}", entry.message), TextStyle::Muted)?, None);
    match entry.kind {
        Kind::Edited => {
            if let Some(before) = &entry.before { row.insert(&label(tag, format!("Avant · {before}"), TextStyle::Muted)?, None); }
            if let Some(after) = &entry.after { row.insert(&label(tag, format!("Après · {after}"), TextStyle::Body)?, None); }
        }
        Kind::Followed => {
            if let Some(body) = &entry.after { row.insert(&label(tag, body.clone(), TextStyle::Body)?, None); }
        }
        Kind::Deleted => {
            if let Some(body) = &entry.before {
                row.insert(&label(tag, format!("Dernière version vérifiée · {body}"), TextStyle::Body)?, None);
            }
        }
    }
    list.insert(&row, None);
    Ok(())
}

async fn room_is_verified(scope: Scope) -> bool {
    let room = sql(VERIFY_SCOPE.to_owned(), vec![scope.owner.to_string(), scope.channel.to_string(), scope.guild.to_string()]).await;
    room.is_ok_and(|room| matches!(room.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)])))
}

async fn show(request: usize, message: Option<u64>) {
    let Some((token, scope)) = current(None) else {
        return toast("Choisis un message à suivre depuis son menu dans un salon textuel de serveur.");
    };
    let Some(tag) = next_tag() else { return; };
    VIEW_REQUEST.set(Some(tag));
    let verified = room_is_verified(scope).await;
    if VIEW_REQUEST.get() != Some(tag) || current(Some(token)).is_none() { return; }
    if !verified { return stop(); }
    let Some((page, pages, rows)) = SESSION.with_borrow(|slot| {
        let journal = &slot.as_ref()?.journal;
        let entries = journal.entries.iter().filter(|entry| message.is_none_or(|id| id == entry.message));
        let pages = entries.clone().count().div_ceil(PAGE_SIZE).max(1);
        let page = request.min(pages - 1);
        Some((page, pages, entries.skip(page * PAGE_SIZE).take(PAGE_SIZE).cloned().collect::<Vec<_>>()))
    }) else { return; };
    PANEL.take();
    let mounted = (|| {
        let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
        let list = Node::create(tag, &Component::Scroll(Scroll { max_height: Some(360), columns: 1 }))?;
        for entry in &rows { lines(tag, &list, entry)?; }
        if rows.is_empty() {
            list.insert(&label(tag, "Aucune entrée dans ce journal.".to_owned(), TextStyle::Muted)?, None);
        }
        root.insert(&list, None);
        let buttons = Node::create(tag, &Component::Row(Stack { gap: Space::Sm, align: Align::Center, wrap: true }))?;
        if page > 0 { buttons.insert(&button(tag + PREVIOUS, "Précédent", ButtonStyle::Ghost)?, None); }
        if page + 1 < pages { buttons.insert(&button(tag + NEXT_PAGE, "Suivant", ButtonStyle::Ghost)?, None); }
        if message.is_some() { buttons.insert(&button(tag + SHOW_ALL, "Tous les messages", ButtonStyle::Ghost)?, None); }
        buttons.insert(&button(tag + REFRESH, "Actualiser", ButtonStyle::Secondary)?, None);
        buttons.insert(&button(tag + STOP, "Arrêter et effacer", ButtonStyle::Danger)?, None);
        root.insert(&buttons, None);
        open_dialog(&Dialog {
            title: TITLE.to_owned(), subtitle: Some(format!("{} · Page {} sur {pages}",
                if tracking_room() { "Suivi des messages visibles" } else { "Messages suivis individuellement" }, page + 1)),
            size: DialogSize::Medium,
        }, &root, None)
    })();
    match mounted {
        Ok(dialog) if VIEW_REQUEST.get() == Some(tag) && current(Some(token)).is_some() => {
            PANEL.set(Some(Panel { tag, session: token, page, message, verified_at: now(), _mount: dialog }));
        }
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher le journal dans ce client."),
    }
}

fn choice(label: &str) -> Choice { Choice { label: label.to_owned(), icon: None, danger: false } }

fn already_following(selected: Selected) -> bool {
    current(None).is_some_and(|(_, scope)| scope.accepts(selected.selection))
        && SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| session.journal.contains(selected.selection.message)))
}

fn tracking_room() -> bool {
    SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| session.anchors.is_some()))
}

fn new_session(token: u32, scope: Scope) -> Option<Session> {
    let filter = Filter { channel: Some(scope.channel), guild: None, author: None };
    let subscriptions = [
        (enabled(EDITS), Gateway::MessageUpdate),
        (enabled(DELETES), Gateway::MessageDelete),
        (enabled(DELETES), Gateway::MessageDeleteBulk),
    ].into_iter().filter(|(enabled, _)| *enabled)
        .filter_map(|(_, event)| subscribe(token, event.name(), filter).ok()).collect::<Vec<_>>();
    (!subscriptions.is_empty()).then(|| Session {
        token, scope, journal: Journal::new(now()), anchors: None, _subscriptions: subscriptions,
    })
}

async fn track_room() {
    if current(None).is_some() && tracking_room() { return show(0, None).await; }
    if CONSENT.get().is_some() { return; }
    if !enabled(EDITS) && !enabled(DELETES) { return toast("Active le suivi des modifications ou des suppressions."); }
    let Some((owner, place)) = foreground() else { return toast("Ouvre un salon textuel de serveur."); };
    let Some(channel) = place.channel else { return toast("Ouvre un salon textuel de serveur."); };
    let Some(ticket) = next_tag() else { return; };
    let consent = Consent { ticket, message: None };
    CONSENT.set(Some(consent));
    let scope = verify_room(owner, channel, place.guild).await;
    if CONSENT.get() != Some(consent) { return; }
    let Some(scope) = scope else {
        CONSENT.set(None);
        return toast("Le salon textuel actif n’a pas pu être vérifié.");
    };
    let answer = choose(Some(TITLE.to_owned()), Some(
        "Suivre les modifications et suppressions des messages affichés dans le salon actif ? Les extraits filtrés restent en mémoire pendant la session du salon.".to_owned(),
    ), vec![choice("Suivre ce salon"), choice("Annuler")]).await;
    if CONSENT.get() != Some(consent) { return; }
    if answer != Some(0) || !scope.current() {
        CONSENT.set(None);
        return;
    }
    let room = room_is_verified(scope).await;
    if CONSENT.get() != Some(consent) { return; }
    CONSENT.set(None);
    if !room || !scope.current() { return; }

    let existing = current(None);
    let initial = if existing.is_none() {
        let Some(session) = new_session(ticket, scope) else { return toast("Ce client ne fournit pas le suivi des messages à Sunbird."); };
        Some(session)
    } else { None };
    let token = existing.map_or(ticket, |(token, _)| token);
    let Ok(drawing) = decorate(token, Decoration::MessageContent.name(), 0) else {
        return toast("Ce client ne fournit pas le suivi des messages affichés à Sunbird.");
    };
    if let Some(session) = initial {
        SESSION.set(Some(session));
        defer(WATCH, u64::from(token));
    }
    SESSION.with_borrow_mut(|slot| {
        if let Some(session) = slot.as_mut().filter(|session| session.token == token && session.scope == scope) {
            session.anchors = Some(Anchors::default());
        }
    });
    DRAWING.set(Some(drawing));
    DRAWING.with_borrow(|slot| {
        if let Some(drawing) = slot { drawing.invalidate(None); }
    });
    toast("Le suivi des messages affichés est actif dans ce salon.");
}

async fn capture_round(token: u32, scope: Scope, batch: &[u64]) -> Option<Vec<u64>> {
    let result = read_anchors(scope, batch).await;
    if current(Some(token)) != Some((token, scope)) { return None; }
    let rows = match result {
        Ok(rows) => rows,
        Err(AnchorFailure::RoomUnverified) => { stop(); return None; }
        Err(AnchorFailure::QueryFailed) => return Some(Vec::new()),
    };
    let at = now();
    Some(SESSION.with_borrow_mut(|slot| {
        let Some(session) = slot.as_mut().filter(|session| session.token == token) else { return Vec::new(); };
        rows.into_iter().filter_map(|(id, author, version)| {
            session.journal.remember_rendered(id, author, version, at).then_some(id)
        }).collect()
    }))
}

fn eligible_anchors(token: u32, batch: &[u64]) -> Vec<u64> {
    SESSION.with_borrow(|slot| {
        let Some(session) = slot.as_ref().filter(|session| session.token == token) else { return Vec::new(); };
        batch.iter().copied().filter(|id| session.journal.wants_render(*id)).collect()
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
        SESSION.with_borrow_mut(|slot| {
            if let Some(session) = slot.as_mut() { session.journal.pin_rendered(selected.selection.message, now()); }
        });
        return show(0, Some(selected.selection.message)).await;
    }
    if CONSENT.get().is_some() { return; }
    if !enabled(EDITS) && !enabled(DELETES) { return toast("Active le suivi des modifications ou des suppressions."); }
    if SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| !session.journal.has_capacity())) {
        return toast("Le journal suit déjà 16 messages dans ce salon.");
    }
    let Some(visible) = visible_version(message) else { return; };
    let Some(ticket) = next_tag() else { return; };
    let consent = Consent { ticket, message: Some(selected.selection.message) };
    CONSENT.set(Some(consent));
    let room = verify_room(selected.selection.account, selected.selection.channel, selected.selection.guild).await;
    if CONSENT.get() != Some(consent) { return; }
    let Some(scope) = room.filter(|scope| scope.current()) else {
        CONSENT.set(None);
        return toast("Le salon textuel de ce message n’a pas pu être vérifié.");
    };
    if eligible(message) != Some(selected) || visible_version(message).as_ref() != Some(&visible) {
        CONSENT.set(None);
        return;
    }
    let choice = choose(Some(TITLE.to_owned()), Some(
        "Suivre ce message dans le salon actif pendant 30 minutes au maximum ? Les extraits filtrés restent en mémoire.".to_owned(),
    ), vec![choice("Suivre le message"), choice("Annuler")]).await;
    if CONSENT.get() != Some(consent) { return; }
    if choice != Some(0) || eligible(message) != Some(selected) || visible_version(message).as_ref() != Some(&visible) {
        CONSENT.set(None);
        return;
    }
    if !scope.current() {
        CONSENT.set(None);
        return;
    }
    let verified = read(scope, selected.selection.message, selected.author).await;
    if CONSENT.get() != Some(consent) { return; }
    CONSENT.set(None);
    if eligible(message) != Some(selected) || !scope.current() || visible_version(message).as_ref() != Some(&visible) { return; }
    let Witness::Verified(mut cached) = verified else { return toast("Ce message n’a pas pu être vérifié dans le cache."); };
    if cached.edited != visible.edited { return toast("Le message a changé. Rouvre son menu pour le suivre."); }
    if cached.excerpt != visible.excerpt { cached.excerpt = None; }
    if current(None).is_none() {
        let Some(session) = new_session(ticket, scope) else { return toast("Ce client ne fournit pas le suivi des messages à Sunbird."); };
        SESSION.set(Some(session));
        defer(WATCH, u64::from(ticket));
    }
    let added = SESSION.with_borrow_mut(|slot| {
        slot.as_mut().filter(|session| session.scope == scope).is_some_and(|session| {
            session.journal.follow(selected.selection.message, selected.author, cached, now())
        })
    });
    if added { show(0, Some(selected.selection.message)).await; }
}

fn dispatch_revision(payload: &Payload, at: u64) -> Option<Revision> {
    Revision::parse(&payload.json().get("edited_timestamp")?.text()?, at)
}

async fn observe(tag: u32, scope: Scope, message: u64, author_hint: Option<u64>, edited: Option<Revision>, at: u64) {
    if current(Some(tag)) != Some((tag, scope)) { return; }
    let reservation = SESSION.with_borrow_mut(|slot| {
        let journal = &mut slot.as_mut()?.journal;
        let author = journal.author(message)?;
        if author_hint.is_some_and(|provided| provided != author) { return None; }
        journal.begin(message, edited).map(|token| (author, token))
    });
    let Some((author, revision)) = reservation else { return; };
    let pending = || current(Some(tag)) == Some((tag, scope))
        && SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| session.journal.pending(message, revision)));
    let mut witness = read(scope, message, author).await;
    if !pending() { return; }
    let confirms = |witness: &Witness| match (witness, edited) {
        (Witness::Absent, None) => true,
        (Witness::Verified(version), Some(edit)) => version.edited == Some(edit),
        _ => false,
    };
    if !confirms(&witness) && !matches!(witness, Witness::Invalid | Witness::Unverified) {
        sleep(125).await;
        if !pending() { return; }
        witness = read(scope, message, author).await;
        if !pending() { return; }
    }
    if matches!(witness, Witness::Unverified) { return stop(); }
    let invalid = matches!(witness, Witness::Invalid);
    SESSION.with_borrow_mut(|slot| {
        if let Some(active) = slot.as_mut() {
            if invalid {
                active.journal.forget(message);
            } else if edited.is_some() {
                let verified = match witness { Witness::Verified(version) => Some(version), _ => None };
                active.journal.finish_edit(message, revision, verified);
            } else {
                active.journal.finish_removal(message, revision, matches!(witness, Witness::Absent), at);
            }
        }
    });
    if invalid { close_view(); }
}

fn setting(key: &str, title: &str, kind: SettingKind) -> Spec {
    Spec { key: key.to_owned(), title: title.to_owned(), description: None, kind }
}

fn switch(key: &str, title: &str, default: bool) -> Spec {
    setting(key, title, SettingKind::Switch(SwitchSpec { default, holds: None }))
}

struct MidnightcordMessageLogger;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Historique local des modifications et suppressions des messages choisis ou affichés dans le salon actif.",
    author: "Midnightcord",
    version: "0.1.0",
)]
impl Plugin for MidnightcordMessageLogger {
    async fn init() -> Result<(), String> {
        FILTER.set(Some(Excerpts::new().map_err(|_| "Impossible d’initialiser le filtre de texte.".to_owned())?));
        define(&[
            switch(EDITS, "Suivre les modifications", true),
            switch(DELETES, "Suivre les suppressions", true),
            switch(IGNORE_BOTS, "Ignorer les messages des bots", true),
            switch(IGNORE_SELF, "Ignorer mes messages", false),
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

    async fn setting_changed(_key: String, _value: Value) { stop(); }

    async fn setting_pressed(key: String) {
        match key.as_str() {
            OPEN => show(0, None).await,
            TRACK_ROOM => track_room().await,
            CLEAR => stop(),
            _ => {}
        }
    }

    async fn account_switched(account: u64) {
        EXPECTED.set(Some(account));
        stop();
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
                    slot.as_mut().is_some_and(|session| session.journal.exclude(selected.selection.message))
                });
                if !removed { return toast("Le journal de ce salon a atteint sa limite d’exclusions."); }
                if CONSENT.get().is_some_and(|consent| consent.message == Some(selected.selection.message)) {
                    CONSENT.set(None);
                }
                close_view();
                toast("L’historique de ce message a été effacé.");
            }
            _ => {}
        }
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if id < 10_000_000_000_000_000 { return None; }
        let scope = SESSION.try_with(|slot| {
            let slot = slot.try_borrow().ok()?;
            let session = slot.as_ref()?;
            (session.token == tag && session.anchors.is_some() && session.journal.wants_render(id))
                .then_some(session.scope)
        }).ok().flatten()?;
        if !scope.current() { return None; }
        let at = now();
        let scheduled = SESSION.try_with(|slot| {
            let mut slot = slot.try_borrow_mut().ok()?;
            let session = slot.as_mut().filter(|session| session.token == tag && session.scope == scope)?;
            Some(session.anchors.as_mut()?.offer(id, at))
        }).ok().flatten().unwrap_or(false);
        if scheduled { defer(CAPTURE, u64::from(tag)); }
        None
    }

    async fn deferred(tag: u32, id: u64) {
        let Ok(token) = u32::try_from(id) else { return; };
        if tag == CAPTURE { return capture_anchors(token).await; }
        if tag != WATCH || current(Some(token)).is_none() { return; }
        sleep(1_000).await;
        let Some((_, scope)) = current(Some(token)) else { return; };
        let recheck = PANEL.with_borrow(|slot| {
            let panel = slot.as_ref()?;
            (panel.session == token && now().saturating_sub(panel.verified_at) >= VERIFY_INTERVAL).then_some(panel.tag)
        });
        if let Some(view) = recheck {
            let verified = room_is_verified(scope).await;
            if current(Some(token)).is_none() { return; }
            let still_visible = PANEL.with_borrow_mut(|slot| {
                let Some(panel) = slot.as_mut().filter(|panel| panel.tag == view) else { return false; };
                panel.verified_at = now();
                true
            });
            if still_visible && !verified { return stop(); }
        }
        // Recover queued draws if the host could not accept an earlier defer.
        capture_anchors(token).await;
        if current(Some(token)).is_some() { defer(WATCH, id); }
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        let Some((_, scope)) = current(Some(tag)) else { return; };
        if payload.channel() != Some(scope.channel) || payload.guild().is_some_and(|guild| guild != scope.guild) { return; }
        let event = payload.event();
        let at = now();
        if event == Gateway::MessageDeleteBulk.name() && enabled(DELETES) {
            let Some(ids) = payload.json().get("ids").filter(|ids| ids.kind() == JsonKind::Array) else { return; };
            for message in ids.items().into_iter().take(100).filter_map(|id| id.text()?.parse::<u64>().ok()) {
                observe(tag, scope, message, None, None, at).await;
            }
        } else if let Some(message) = payload.id() {
            if event == Gateway::MessageUpdate.name() && enabled(EDITS) {
                let Some(edited) = dispatch_revision(payload, at) else { return; };
                observe(tag, scope, message, payload.author(), Some(edited), at).await;
            } else if event == Gateway::MessageDelete.name() && enabled(DELETES) {
                observe(tag, scope, message, None, None, at).await;
            }
        }
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        let selected = PANEL.with_borrow(|slot| {
            let panel = slot.as_ref()?;
            Some((tag.checked_sub(panel.tag).filter(|offset| *offset < 8)?, panel.session, panel.page, panel.message))
        });
        let Some((offset, session, page, message)) = selected else { return; };
        if current(Some(session)).is_none() { return; }
        if offset == 0 && matches!(&event, UiEvent::Dismissed) { close_view(); }
        if !matches!(&event, UiEvent::Press) { return; }
        match offset {
            REFRESH => show(0, message).await,
            NEXT_PAGE => show(page + 1, message).await,
            PREVIOUS => show(page.saturating_sub(1), message).await,
            SHOW_ALL => show(0, None).await,
            STOP => stop(),
            _ => {}
        }
    }
}
