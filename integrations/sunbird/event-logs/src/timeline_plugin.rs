/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell as LocalCell, RefCell};

use crate::{
    member_plugin as members,
    mentions::{Position, Scope, SourceRequest},
    plugin::{self as mentions, cached_scope, exports::sunbird::plugin::ui_handler::Event as UiEvent},
    relationship_plugin as relationships,
    timeline::{Category, Event, PAGE_SIZE, Period, filtered, page, search, unread_rows, utc},
    timeout_plugin as timeouts,
};
use crate::plugin::sunbird::plugin::{
    host::{current_user, defer, sleep},
    settings::{Kind as SettingKind, Spec},
    stores::{Cell, sql},
    ui::{
        Align, Button, ButtonStyle, Component, Dialog, DialogSize, Input, InputStyle, Mounted,
        Node, Space, Stack, Text, TextStyle, UiError, current_place, open_dialog, open_url, toast,
    },
};

pub(super) const OPEN: &str = "eventLogsTimelineOpen";
pub(super) const FIRST_TAG: u32 = 0x1000_0000;
const END_TAG: u32 = 0x2000_0000;
pub(super) const WATCH: u32 = END_TAG - 1;
const TITLE: &str = "Journal des événements";
const MIN_ID: u64 = 10_000_000_000_000_000;
const SEARCH: u32 = 1;
const DATE: u32 = 2;
const APPLY: u32 = 3;
const RESET: u32 = 4;
const REFRESH: u32 = 5;
const PREVIOUS: u32 = 6;
const NEXT: u32 = 7;
const SERVER: u32 = 8;
const FIRST_CATEGORY: u32 = 9;
const CATEGORY_COUNT: u32 = 5;
const FIRST_SOURCE: u32 = FIRST_CATEGORY + CATEGORY_COUNT;
const UNREAD_ONLY: u32 = FIRST_SOURCE + PAGE_SIZE as u32;
const MARK_READ: u32 = UNREAD_ONLY + 1;
const STRIDE: u32 = MARK_READ + 1;
const OWNER_SQL: &str = include_str!("timeline-owner.sql");
const ROOM_SQL: &str = concat!(
    include_str!("../../message-logger-native/src/scope.sql"),
    "SELECT 1 FROM scope WHERE ?3 <> ''",
);
const CATEGORIES: [Option<Category>; CATEGORY_COUNT as usize] = [
    None, Some(Category::Mentions), Some(Category::Members), Some(Category::Timeouts), Some(Category::Relationships),
];

#[derive(Clone, Copy, PartialEq, Eq)]
struct Context {
    owner: u64,
    channel: Option<u64>,
    guild: Option<u64>,
}

impl Context {
    fn position(self) -> Option<Position> {
        Some(Position { account: self.owner, channel: self.channel?, guild: self.guild })
    }
}

#[derive(Clone, Default)]
struct View {
    category: Option<Category>,
    query: String,
    date: String,
    server_only: bool,
    unread_only: bool,
    page: usize,
}

struct Panel {
    context: Context,
    tag: u32,
    view: View,
    query: Option<String>,
    date: Option<String>,
    entries: Vec<Event>,
    source: Option<(u32, SourceRequest)>,
    marking: bool,
    _mount: Mounted,
}

thread_local! {
    static EXPECTED: LocalCell<Option<u64>> = const { LocalCell::new(None) };
    static NEXT_TAG: LocalCell<u32> = const { LocalCell::new(FIRST_TAG) };
    static REQUEST: LocalCell<Option<u32>> = const { LocalCell::new(None) };
    static PANEL: RefCell<Option<Panel>> = const { RefCell::new(None) };
}

pub(super) fn setting() -> Spec {
    Spec { key: OPEN.to_owned(), title: TITLE.to_owned(), description: None, kind: SettingKind::Button(None) }
}

pub(super) fn owns(tag: u32) -> bool { (FIRST_TAG..END_TAG).contains(&tag) }

pub(super) fn account_switched(account: u64) {
    EXPECTED.set(Some(account));
    close();
}

fn close() {
    REQUEST.set(None);
    PANEL.take();
}

fn remove_panel(tag: u32) {
    if PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|panel| panel.tag == tag)) {
        PANEL.take();
    }
    if REQUEST.get() == Some(tag) { REQUEST.set(None); }
}

pub(super) fn pending_source_message(session: u32) -> Option<u64> {
    PANEL.with_borrow(|slot| {
        let (ticket, request) = slot.as_ref()?.source.as_ref()?;
        (*ticket == session).then(|| request.message())
    })
}

pub(super) fn invalidate_source(session: u32, message: u64, author: Option<u64>) {
    PANEL.with_borrow_mut(|slot| {
        if let Some((ticket, request)) = slot.as_mut().and_then(|panel| panel.source.as_mut())
            && *ticket == session
        {
            request.invalidate(message, author);
        }
    });
}

fn selected() -> Option<Context> {
    let owner = current_user().filter(|&id| id >= MIN_ID && EXPECTED.get().is_none_or(|expected| id == expected))?;
    let place = current_place();
    (current_user() == Some(owner) && place.channel.is_none_or(|id| id >= MIN_ID)
        && place.guild.is_none_or(|id| id >= MIN_ID))
        .then_some(Context { owner, channel: place.channel, guild: place.guild })
}

fn current(context: Context, entry: &Event) -> bool {
    match entry {
        Event::Mention(ticket, scope, row) => mentions::timeline_contains(*ticket, *scope, *row),
        Event::Member(ticket, scope, entry) => members::timeline_current(*ticket, *scope, entry),
        Event::Timeout(ticket, scope, entry) => timeouts::timeline_current(*ticket, *scope, *entry),
        Event::Relationship { ticket, displayed, .. } => relationships::timeline_current(context.owner, *ticket, displayed),
    }
}

async fn verify(context: Context, room: Option<Scope>) -> bool {
    let (query, args) = if let Some(room) = room {
        if !room.accepts(context.position()) { return false; }
        (ROOM_SQL, vec![room.account.to_string(), room.channel.to_string(), room.guild.to_string()])
    } else {
        (OWNER_SQL, vec![context.owner.to_string()])
    };
    sql(query.to_owned(), args).await
        .is_ok_and(|result| matches!(result.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)])))
}

async fn visible(entry: &Event) -> bool {
    if let Event::Mention(_, room, row) = entry {
        return mentions::timeline_visible(*room, row.entry).await;
    }
    true
}

async fn verify_rows(context: Context, entries: &[Event], here: impl Fn() -> bool) -> bool {
    if !here() || !verify(context, entries.iter().find_map(Event::room)).await || !here() {
        return false;
    }
    for entry in entries {
        if !visible(entry).await || !here() { return false; }
    }
    true
}

fn line(tag: u32, value: String, style: TextStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Text(Text { value, style, color: None }))
}

fn row(tag: u32) -> Result<Node, UiError> {
    Node::create(tag, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: true }))
}

fn button(tag: u32, label: &str, active: bool) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button {
        label: label.to_owned(), icon: None, style: ButtonStyle::Ghost, active, disabled: false,
    }))
}

fn mount(tag: u32, context: Context, view: View, server: bool, has_unread: bool, pages: usize, entries: Vec<Event>) -> Result<Panel, UiError> {
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    let filters = row(tag)?;
    for (index, category) in CATEGORIES.iter().enumerate() {
        filters.insert(&button(tag + FIRST_CATEGORY + index as u32, category.map_or("Tous", Category::label),
            view.category == *category)?, None);
    }
    if server || view.server_only {
        filters.insert(&button(tag + SERVER, "Serveur affiché", view.server_only)?, None);
    }
    if has_unread || view.unread_only {
        let label = if view.unread_only { "Afficher tous les événements" } else { "Non lus uniquement" };
        filters.insert(&button(tag + UNREAD_ONLY, label, view.unread_only)?, None);
    }
    root.insert(&filters, None);
    let fields = row(tag)?;
    fields.insert(&Node::create(tag + SEARCH, &Component::Input(Input {
        initial: view.query.clone(), placeholder: "Rechercher un événement".to_owned(), style: InputStyle::Search,
        multiline: false,
    }))?, None);
    fields.insert(&Node::create(tag + DATE, &Component::Input(Input {
        initial: view.date.clone(), placeholder: "Date UTC AAAA-MM-JJ ou début..fin".to_owned(), style: InputStyle::Plain,
        multiline: false,
    }))?, None);
    fields.insert(&button(tag + APPLY, "Appliquer", false)?, None);
    if !view.query.is_empty() || !view.date.is_empty() {
        fields.insert(&button(tag + RESET, "Effacer la recherche", false)?, None);
    }
    root.insert(&fields, None);
    if entries.is_empty() {
        root.insert(&line(tag, "Aucun événement vérifié pour cette sélection.".to_owned(), TextStyle::Muted)?, None);
    }
    for (index, entry) in entries.iter().enumerate() {
        let name = entry.detail().map_or_else(|| entry.title().to_owned(), |detail| format!("{} · {detail}", entry.title()));
        let date = utc(entry.at()).unwrap_or_else(|| "Date indisponible".to_owned());
        let unread = if entry.unread() { " · Non lu" } else { "" };
        root.insert(&line(tag, format!("{name}\n{} · {date}{unread}", entry.category().label()), TextStyle::Body)?, None);
        if entry.mention_source().is_some() {
            root.insert(&button(tag + FIRST_SOURCE + index as u32, "Ouvrir dans Discord", false)?, None);
        }
    }
    let controls = row(tag)?;
    if view.page > 0 { controls.insert(&button(tag + PREVIOUS, "Plus récents", false)?, None); }
    if view.page + 1 < pages { controls.insert(&button(tag + NEXT, "Plus anciens", false)?, None); }
    controls.insert(&button(tag + REFRESH, "Actualiser", false)?, None);
    if unread_rows(&entries).next().is_some() {
        controls.insert(&button(tag + MARK_READ, "Marquer les événements affichés comme lus", false)?, None);
    }
    root.insert(&controls, None);
    let subtitle = Some(format!("Journaux actifs · Page {} sur {pages}", view.page + 1));
    let mounted = open_dialog(&Dialog { title: TITLE.to_owned(), subtitle, size: DialogSize::Medium }, &root, None)?;
    Ok(Panel {
        context, tag, query: Some(view.query.clone()), date: Some(view.date.clone()), view, entries,
        source: None, marking: false, _mount: mounted,
    })
}

pub(super) async fn open() {
    let Some(context) = selected() else { return toast("Ouvre le journal depuis ton compte Discord."); };
    close();
    show(context, View::default()).await;
}

async fn show(context: Context, mut view: View) {
    let tag = NEXT_TAG.get();
    let Some(next) = tag.checked_add(STRIDE).filter(|next| *next < WATCH) else { return; };
    NEXT_TAG.set(next);
    REQUEST.set(Some(tag));
    let here = || REQUEST.get() == Some(tag) && selected() == Some(context);
    let verified = verify(context, None).await;
    if !here() { return; }
    if !verified { close(); return toast("Le cache du compte actif n’a pas pu être vérifié."); }
    let candidate = match context.position() {
        Some(position) => cached_scope(position).await,
        None => None,
    };
    if !here() { return; }
    let room = if let Some(scope) = candidate {
        verify(context, Some(scope)).await.then_some(scope)
    } else {
        None
    };
    if !here() { return; }
    let mut entries = Vec::new();
    relationships::timeline(context.owner, &mut entries);
    if let Some(room) = room {
        mentions::timeline(room, &mut entries);
        members::timeline(room, &mut entries);
        timeouts::timeline(room, &mut entries);
    }
    let has_unread = unread_rows(&entries).next().is_some();
    if view.unread_only { entries.retain(Event::unread); }
    let entries = filtered(entries, view.category, &view.query, Period::parse(&view.date), view.server_only);
    let (index, pages, candidates) = page(&entries, view.page);
    view.page = index;
    let mut visible_rows = Vec::new();
    for entry in candidates {
        let visible = visible(entry).await;
        if !here() { return; }
        if visible && current(context, entry) { visible_rows.push(entry.clone()); }
    }
    let visible_room = visible_rows.iter().find_map(Event::room);
    let verified = verify(context, visible_room).await;
    if !here() { return; }
    if !verified { close(); return toast("Le contexte du journal a changé."); }
    visible_rows.retain(|entry| current(context, entry));
    PANEL.take();
    match mount(tag, context, view, room.is_some(), has_unread, pages, visible_rows) {
        Ok(panel) if here() => {
            PANEL.set(Some(panel));
            defer(WATCH, u64::from(tag));
        }
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher le journal dans ce client."),
    }
}

fn snapshot(tag: u32) -> Option<(Context, Vec<Event>)> {
    PANEL.with_borrow(|slot| {
        let panel = slot.as_ref().filter(|panel| panel.tag == tag)?;
        Some((panel.context, panel.entries.clone()))
    })
}

pub(super) async fn watch(id: u64) {
    let Ok(tag) = u32::try_from(id) else { return; };
    let Some((context, entries)) = snapshot(tag) else { return; };
    let here = || selected() == Some(context)
        && PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|panel| panel.tag == tag))
        && entries.iter().all(|entry| current(context, entry));
    for _ in 0..5 {
        sleep(1_000).await;
        if !here() { return remove_panel(tag); }
    }
    if !verify_rows(context, &entries, here).await { return remove_panel(tag); }
    defer(WATCH, id);
}

fn date_input(value: String) -> Option<String> {
    if value.len() > 24 { return None; }
    let value = value.trim();
    (value.is_empty() || Period::parse(value).is_some()).then(|| value.to_owned())
}

async fn open_mention(context: Context, base: u32, index: usize) {
    let target = PANEL.with_borrow_mut(|slot| {
        let panel = slot.as_mut().filter(|panel| panel.tag == base && panel.source.is_none() && !panel.marking)?;
        let (session, scope, entry) = panel.entries.get(index)?.mention_source()?;
        panel.source = Some((session, SourceRequest::new(entry)?));
        Some((session, scope, entry))
    });
    let Some((session, scope, entry)) = target else { return; };
    let visible = mentions::timeline_current(session, scope, entry) && mentions::source_visible(scope, entry).await;
    let request = PANEL.with_borrow_mut(|slot| {
        slot.as_mut().filter(|panel| panel.tag == base)?.source.take()
    });
    if REQUEST.get() != Some(base) || selected() != Some(context)
        || !request.is_some_and(|(ticket, request)| ticket == session && mentions::permits_source(session, scope, &request))
    {
        return;
    }
    if !visible {
        toast("Ce message n’est plus vérifiable dans le salon actif.");
        return;
    }
    if open_url(&scope.discord_url(entry.message)).is_err() {
        toast("Impossible d’ouvrir cette mention dans Discord.");
    } else {
        remove_panel(base);
    }
}

async fn mark_displayed(context: Context, base: u32) {
    let targets = PANEL.with_borrow_mut(|slot| {
        let panel = slot.as_mut().filter(|panel| panel.tag == base && !panel.marking && panel.source.is_none())?;
        let entries = unread_rows(&panel.entries).cloned().collect::<Vec<_>>();
        if entries.is_empty() { return None; }
        panel.marking = true;
        Some((panel.view.clone(), entries))
    });
    let Some((mut view, entries)) = targets else { return; };
    let here = || REQUEST.get() == Some(base) && selected() == Some(context)
        && PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|panel| panel.tag == base))
        && entries.iter().all(|entry| current(context, entry));
    if !verify_rows(context, &entries, here).await {
        PANEL.with_borrow_mut(|slot| {
            if let Some(panel) = slot.as_mut().filter(|panel| panel.tag == base) { panel.marking = false; }
        });
        return;
    }
    for entry in entries {
        match entry {
            Event::Mention(ticket, scope, row) => mentions::mark_read(ticket, scope, row),
            Event::Relationship { ticket, displayed, .. } => relationships::mark_read(context.owner, ticket, &displayed),
            _ => {}
        }
    }
    if view.unread_only { view.page = 0; }
    show(context, view).await;
}

pub(super) async fn ui_event(tag: u32, event: UiEvent) {
    let hit = PANEL.with_borrow(|slot| {
        let panel = slot.as_ref()?;
        let offset = tag.checked_sub(panel.tag).filter(|offset| *offset < STRIDE)?;
        Some((panel.context, panel.tag, offset))
    });
    let Some((context, base, offset)) = hit else { return; };
    if selected() != Some(context) || (offset == 0 && matches!(event, UiEvent::Dismissed)) { return close(); }
    if REQUEST.get() != Some(base) { return; }
    if matches!(event, UiEvent::Press) {
        if offset == MARK_READ { return mark_displayed(context, base).await; }
        if (FIRST_SOURCE..UNREAD_ONLY).contains(&offset) {
            return open_mention(context, base, (offset - FIRST_SOURCE) as usize).await;
        }
    }
    let view = PANEL.with_borrow_mut(|slot| {
        let panel = slot.as_mut().filter(|panel| panel.tag == base)?;
        let mut view = panel.view.clone();
        let apply = match (offset, event) {
            (SEARCH, UiEvent::Input(value)) => { panel.query = search(value); return None; }
            (DATE, UiEvent::Input(value)) => { panel.date = date_input(value); return None; }
            (SEARCH, UiEvent::Submit(value)) => { panel.query = search(value); true }
            (DATE, UiEvent::Submit(value)) => { panel.date = date_input(value); true }
            (APPLY, UiEvent::Press) => true,
            (RESET, UiEvent::Press) => { view.query.clear(); view.date.clear(); view.page = 0; false }
            (PREVIOUS, UiEvent::Press) => { view.page = view.page.saturating_sub(1); false }
            (NEXT, UiEvent::Press) => { view.page = view.page.saturating_add(1); false }
            (REFRESH, UiEvent::Press) => false,
            (SERVER, UiEvent::Press) => { view.server_only = !view.server_only; view.page = 0; false }
            (UNREAD_ONLY, UiEvent::Press) => { view.unread_only = !view.unread_only; view.page = 0; false }
            (category, UiEvent::Press) if (FIRST_CATEGORY..FIRST_CATEGORY + CATEGORY_COUNT).contains(&category) => {
                view.category = CATEGORIES[(category - FIRST_CATEGORY) as usize];
                view.page = 0;
                false
            }
            _ => return None,
        };
        if apply {
            let Some((query, date)) = panel.query.clone().zip(panel.date.clone()) else {
                toast("Saisis une recherche sur une ligne et une date ou une période UTC au format indiqué.");
                return None;
            };
            view.query = query;
            view.date = date;
            view.page = 0;
        }
        Some(view)
    });
    if let Some(view) = view { show(context, view).await; }
}
