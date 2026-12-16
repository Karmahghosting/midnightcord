/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell as LocalCell, RefCell};

use crate::{
    members::{Journal, Kind, LIFETIME, MIN_ID, PageRow, Witness, id, search, timestamp},
    mentions::{Position, Scope},
    plugin::{cached_scope, exports::sunbird::plugin::ui_handler::Event as UiEvent},
    timeline::Event as TimelineEvent,
    timestamp::current_civil_time,
};
use crate::plugin::sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, now, sleep},
    json::{Kind as JsonKind, Value as JsonValue},
    settings::{Kind as SettingKind, Spec, SwitchSpec, Value, get},
    stores::{Cell, sql},
    ui::{
        Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, Input, InputStyle,
        Mounted, Node, Space, Stack, Text, TextStyle, UiError, choose, copy, current_place, open_dialog, toast,
    },
};

pub(super) const ENABLED: &str = "eventLogsMembersEnabled";
pub(super) const OPEN: &str = "eventLogsMembersOpen";
pub(super) const FIRST_TAG: u32 = 0x2000_0000;
const END_TAG: u32 = 0x4000_0000;
const WATCH: u32 = END_TAG - 1;
const DRAIN: u32 = END_TAG - 2;
const TITLE: &str = "Journal des arrivées et départs";
const COPY_TITLE: &str = "Copier l’identifiant d’un membre";
const PREVIOUS: u32 = 1;
const NEXT: u32 = 2;
const REFRESH: u32 = 3;
const STOP: u32 = 4;
const SEARCH: u32 = 5;
const APPLY_SEARCH: u32 = 6;
const RESET_SEARCH: u32 = 7;
const FIRST_FILTER: u32 = 8;
const COPY_MEMBER: u32 = FIRST_FILTER + FILTERS.len() as u32;
const TAG_STRIDE: u32 = 16;
const VERIFY_INTERVAL: u64 = 5_000;
const FILTERS: [(Option<Kind>, &str); 3] = [
    (None, "Tous"), (Some(Kind::Joined), "Arrivées"), (Some(Kind::Left), "Départs et retraits"),
];
const VERIFY_ROOM: &str = concat!(
    include_str!("../../message-logger-native/src/scope.sql"),
    "SELECT 1 FROM scope WHERE ?3 <> ''",
);
const MEMBER_WITNESS: &str = concat!(
    include_str!("../../message-logger-native/src/scope.sql"),
    include_str!("member-witness.sql"),
);

struct Session {
    ticket: u32,
    scope: Scope,
    expires: u64,
    verified_at: u64,
    journal: Journal,
    _subscriptions: [Subscription; 2],
}

#[derive(Clone, Default)]
struct View {
    filter: Option<Kind>,
    search: String,
    page: usize,
}

#[derive(Clone)]
struct DisplayedMember {
    sequence: u64,
    description: String,
    time: String,
}

struct Panel {
    ticket: u32,
    tag: u32,
    view: View,
    draft: Option<String>,
    rows: Vec<DisplayedMember>,
    _mount: Mounted,
}

thread_local! {
    static EXPECTED: LocalCell<Option<u64>> = const { LocalCell::new(None) };
    static NEXT_TAG: LocalCell<u32> = const { LocalCell::new(FIRST_TAG) };
    static CONSENT: LocalCell<Option<u32>> = const { LocalCell::new(None) };
    static VIEW_REQUEST: LocalCell<Option<u32>> = const { LocalCell::new(None) };
    static COPY_REQUEST: LocalCell<Option<u32>> = const { LocalCell::new(None) };
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    static PANEL: RefCell<Option<Panel>> = const { RefCell::new(None) };
}

pub(super) fn owns(tag: u32) -> bool { (FIRST_TAG..END_TAG).contains(&tag) }

pub(super) fn settings() -> [Spec; 2] {
    [
        Spec {
            key: ENABLED.to_owned(),
            title: "Autoriser un journal local des arrivées et départs".to_owned(),
            description: None,
            kind: SettingKind::Switch(SwitchSpec { default: false, holds: None }),
        },
        Spec { key: OPEN.to_owned(), title: TITLE.to_owned(), description: None, kind: SettingKind::Button(None) },
    ]
}

fn next_tag() -> Option<u32> {
    let tag = NEXT_TAG.get();
    NEXT_TAG.set(tag.checked_add(TAG_STRIDE).filter(|next| *next < DRAIN)?);
    Some(tag)
}

fn position() -> Option<Position> {
    if !matches!(get(ENABLED), Value::Switch(true)) { return None; }
    let account = current_user().filter(|&id| id >= MIN_ID && EXPECTED.get().is_none_or(|expected| id == expected))?;
    let place = current_place();
    let channel = place.channel.filter(|&id| id >= MIN_ID)?;
    (current_user() == Some(account) && place.guild.is_none_or(|id| id >= MIN_ID))
        .then_some(Position { account, channel, guild: place.guild })
}

pub(super) fn stop() {
    CONSENT.set(None);
    VIEW_REQUEST.set(None);
    COPY_REQUEST.set(None);
    PANEL.take();
    SESSION.take();
}

pub(super) fn account_switched(account: u64) {
    EXPECTED.set(Some(account));
    stop();
}

pub(super) fn timeline(scope: Scope, entries: &mut Vec<TimelineEvent>) {
    let Some((ticket, verified, _)) = current(None) else { return; };
    if verified != scope { return; }
    SESSION.with_borrow(|slot| {
        if let Some(session) = slot.as_ref().filter(|session| session.ticket == ticket) {
            entries.extend(session.journal.timeline_entries().cloned()
                .map(|entry| TimelineEvent::Member(ticket, scope, entry)));
        }
    });
}

pub(super) fn timeline_current(ticket: u32, scope: Scope, entry: &crate::members::Entry) -> bool {
    current(Some(ticket)).is_some_and(|(_, active, _)| active == scope)
        && SESSION.with_borrow(|slot| slot.as_ref()
            .is_some_and(|session| session.journal.timeline_entries().any(|row| row == entry)))
}

fn current(ticket: Option<u32>) -> Option<(u32, Scope, u64)> {
    let at = now();
    let (active, scope, expires, recent) = SESSION.with_borrow(|slot| {
        let session = slot.as_ref()?;
        Some((session.ticket, session.scope, session.expires, session.journal.current(at)))
    })?;
    if ticket.is_some_and(|ticket| ticket != active) { return None; }
    if !recent || !scope.accepts(position()) {
        stop();
        return None;
    }
    Some((active, scope, expires))
}

fn args(scope: Scope) -> Vec<String> {
    vec![scope.account.to_string(), scope.channel.to_string(), scope.guild.to_string()]
}

async fn verify_room(scope: Scope) -> bool {
    sql(VERIFY_ROOM.to_owned(), args(scope)).await
        .is_ok_and(|result| matches!(result.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)])))
}

fn mark_verified(ticket: u32) {
    SESSION.with_borrow_mut(|slot| {
        if let Some(session) = slot.as_mut().filter(|session| session.ticket == ticket) {
            session.verified_at = now();
        }
    });
}

async fn read_member(scope: Scope, member: u64) -> Option<Witness> {
    let mut args = args(scope);
    args.push(member.to_string());
    let Ok(result) = sql(MEMBER_WITNESS.to_owned(), args).await else { return Some(Witness::Invalid); };
    match result.rows.as_slice() {
        [] => None,
        [row] => Some(match row.as_slice() {
            [Cell::Text(state), Cell::Null] if state == "absent" => Witness::Absent,
            [Cell::Text(state), Cell::Null] if state == "present" => Witness::Present(None),
            [Cell::Text(state), Cell::Text(value)] if state == "present" =>
                timestamp(value).map_or(Witness::Invalid, |at| Witness::Present(Some(at))),
            _ => Witness::Invalid,
        }),
        _ => Some(Witness::Invalid),
    }
}

fn choice(label: &str) -> Choice { Choice { label: label.to_owned(), icon: None, danger: false } }

pub(super) async fn open() {
    if let Some((ticket, _, _)) = current(None) { return show(ticket, View::default()).await; }
    if CONSENT.get().is_some() { return; }
    let Some(selected) = position() else {
        return toast("Active le journal puis ouvre un salon textuel de serveur.");
    };
    let Some(ticket) = next_tag() else { return; };
    CONSENT.set(Some(ticket));
    let result = start(ticket, selected).await;
    if CONSENT.get() == Some(ticket) { CONSENT.set(None); }
    if let Err(message) = result { toast(message); }
}

async fn start(ticket: u32, selected: Position) -> Result<(), &'static str> {
    const UNVERIFIED: &str = "Le salon textuel du compte actif n’a pas pu être vérifié.";
    const UNAVAILABLE: &str = "Ce client ne fournit pas les deux événements d’arrivée et de départ à Sunbird.";
    let cached = cached_scope(selected).await;
    if CONSENT.get() != Some(ticket) || position() != Some(selected) { return Ok(()); }
    let scope = cached.ok_or(UNVERIFIED)?;
    let still_selected = || CONSENT.get() == Some(ticket) && scope.accepts(position());
    let verified = verify_room(scope).await;
    if !still_selected() { return Ok(()); }
    if !verified { return Err(UNVERIFIED); }
    let answer = choose(Some(TITLE.to_owned()), Some(
        "Suivre pendant 30 minutes les arrivées et départs de ce serveur ? Le journal reste en mémoire et s’efface si tu quittes le salon ou changes de compte.".to_owned(),
    ), vec![choice("Démarrer le journal"), choice("Annuler")]).await;
    if answer != Some(0) || !still_selected() { return Ok(()); }
    let verified = verify_room(scope).await;
    if !still_selected() { return Ok(()); }
    if !verified { return Err(UNVERIFIED); }
    let filter = || Filter { channel: None, guild: Some(scope.guild), author: None };
    let joins = subscribe(ticket, Kind::Joined.event(), filter()).map_err(|_| UNAVAILABLE)?;
    let leaves = subscribe(ticket, Kind::Left.event(), filter()).map_err(|_| UNAVAILABLE)?;
    if !still_selected() { return Ok(()); }
    let at = now();
    let Some(expires) = at.checked_add(LIFETIME) else { return Ok(()); };
    SESSION.set(Some(Session {
        ticket, scope, expires, verified_at: at, journal: Journal::new(at), _subscriptions: [joins, leaves],
    }));
    defer(WATCH, u64::from(ticket));
    show(ticket, View::default()).await;
    Ok(())
}

fn text(root: &JsonValue, key: &str) -> Option<String> {
    let value = root.get(key)?;
    (value.kind() == JsonKind::Text).then(|| value.text()).flatten()
}

pub(super) fn observe(ticket: u32, payload: &Payload) {
    let Some((_, scope, _)) = current(Some(ticket)) else { return; };
    let name = payload.event();
    let Some(kind) = [Kind::Joined, Kind::Left].into_iter().find(|kind| kind.event() == name) else { return; };
    if payload.guild() != Some(scope.guild) { return; }
    let json = payload.json();
    if json.kind() != JsonKind::Object
        || text(&json, "guild_id").as_deref().and_then(id) != Some(scope.guild)
    {
        return;
    }
    let Some(user) = json.get("user").filter(|value| value.kind() == JsonKind::Object) else { return; };
    let Some(member) = text(&user, "id").as_deref().and_then(id) else { return; };
    if json.get("user_id").is_some() && text(&json, "user_id").as_deref().and_then(id) != Some(member) { return; }
    if member == scope.account {
        if kind == Kind::Left { stop(); }
        return;
    }
    let joined = text(&json, "joined_at").as_deref().and_then(timestamp);
    let global_name = text(&user, "global_name");
    let username = text(&user, "username");
    let names = [global_name.as_deref().unwrap_or_default(), username.as_deref().unwrap_or_default()];
    let schedule = SESSION.with_borrow_mut(|slot| {
        slot.as_mut().filter(|session| session.ticket == ticket)
            .is_some_and(|session| session.journal.offer(kind, member, names, now(), joined))
    });
    if schedule { defer(DRAIN, u64::from(ticket)); }
}

async fn drain(ticket: u32) {
    while let Some((_, scope, _)) = current(Some(ticket)) {
        let reading = SESSION.with_borrow_mut(|slot| slot.as_mut()?.journal.begin());
        let Some(reading) = reading else { return; };
        let pending = || SESSION.with_borrow(|slot| {
            slot.as_ref().is_some_and(|session| session.ticket == ticket && session.journal.pending(&reading))
        });
        let witness = read_member(scope, reading.member()).await;
        if current(Some(ticket)).is_none() { return; }
        let Some(mut witness) = witness else { return stop(); };
        if !pending() { continue; }
        if !reading.agrees(witness) {
            sleep(125).await;
            if current(Some(ticket)).is_none() { return; }
            if !pending() { continue; }
            let retry = read_member(scope, reading.member()).await;
            if current(Some(ticket)).is_none() { return; }
            let Some(retry) = retry else { return stop(); };
            witness = retry;
        }
        if witness != Witness::Invalid { mark_verified(ticket); }
        SESSION.with_borrow_mut(|slot| {
            if let Some(session) = slot.as_mut().filter(|session| session.ticket == ticket) {
                session.journal.finish(reading, witness);
            }
        });
    }
}

async fn watch(ticket: u32) {
    let Some((_, scope, expires)) = current(Some(ticket)) else { return; };
    sleep(expires.saturating_sub(now()).clamp(1, 1_000) as u32).await;
    if current(Some(ticket)).is_none() { return; }
    let overdue = SESSION.with_borrow(|slot| {
        slot.as_ref().is_some_and(|session| now().saturating_sub(session.verified_at) >= VERIFY_INTERVAL)
    });
    if overdue {
        let verified = verify_room(scope).await;
        if current(Some(ticket)).is_none() { return; }
        if !verified { return stop(); }
        mark_verified(ticket);
    }
    defer(WATCH, u64::from(ticket));
}

pub(super) async fn deferred(tag: u32, id: u64) {
    let Ok(ticket) = u32::try_from(id) else { return; };
    match tag {
        WATCH => watch(ticket).await,
        DRAIN => drain(ticket).await,
        _ => {}
    }
}

fn line(tag: u32, value: String, style: TextStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Text(Text { value, style, color: None }))
}

fn button(tag: u32, label: &str, active: bool) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button {
        label: label.to_owned(), icon: None, style: ButtonStyle::Ghost, active, disabled: false,
    }))
}

fn row(tag: u32) -> Result<Node, UiError> {
    Node::create(tag, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: true }))
}

fn mount(ticket: u32, tag: u32, mut view: View) -> Result<Panel, UiError> {
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    let search_row = row(tag)?;
    search_row.insert(&Node::create(tag + SEARCH, &Component::Input(Input {
        initial: view.search.clone(), placeholder: "Rechercher un membre ou un événement".to_owned(),
        style: InputStyle::Search, multiline: false,
    }))?, None);
    search_row.insert(&button(tag + APPLY_SEARCH, "Rechercher", false)?, None);
    if !view.search.is_empty() {
        search_row.insert(&button(tag + RESET_SEARCH, "Effacer la recherche", false)?, None);
    }
    root.insert(&search_row, None);
    let filters = row(tag)?;
    for (index, (kind, label)) in FILTERS.iter().enumerate() {
        filters.insert(&button(tag + FIRST_FILTER + index as u32, label, view.filter == *kind)?, None);
    }
    root.insert(&filters, None);
    let (index, pages, rows) = SESSION.with_borrow(|slot| {
        let session = slot.as_ref().filter(|session| session.ticket == ticket).ok_or(UiError::Refused)?;
        let page = session.journal.page(view.filter, &view.search, view.page);
        let rows = page.rows.into_iter().map(|PageRow { sequence, entry }| {
            let time = current_civil_time(entry.at, 0).map(|time| format!("{time}:{:02} UTC", entry.at / 1000 % 60))
                .unwrap_or_else(|| "Date indisponible".to_owned());
            DisplayedMember { sequence, description: format!("{} · {}", entry.kind.label(), entry.label), time }
        }).collect::<Vec<_>>();
        Ok((page.index, page.count, rows))
    })?;
    view.page = index;
    if rows.is_empty() {
        let message = if view.search.is_empty() { "Aucun événement confirmé pour ce filtre." }
            else { "Aucun événement ne correspond à la recherche." };
        root.insert(&line(tag, message.to_owned(), TextStyle::Muted)?, None);
    }
    for row in &rows {
        root.insert(&line(tag, format!("{}\n{}", row.description, row.time), TextStyle::Body)?, None);
    }
    let controls = row(tag)?;
    controls.insert(&button(tag + REFRESH, "Actualiser", false)?, None);
    if index > 0 { controls.insert(&button(tag + PREVIOUS, "Plus récents", false)?, None); }
    if index + 1 < pages { controls.insert(&button(tag + NEXT, "Plus anciens", false)?, None); }
    if !rows.is_empty() { controls.insert(&button(tag + COPY_MEMBER, COPY_TITLE, false)?, None); }
    controls.insert(&button(tag + STOP, "Arrêter et effacer", false)?, None);
    root.insert(&controls, None);
    let dialog = open_dialog(&Dialog {
        title: TITLE.to_owned(), subtitle: Some(format!("Suivi en mémoire · Page {} sur {pages}", index + 1)),
        size: DialogSize::Medium,
    }, &root, None)?;
    Ok(Panel { ticket, tag, draft: Some(view.search.clone()), view, rows, _mount: dialog })
}

async fn show(ticket: u32, view: View) {
    let Some((_, scope, _)) = current(Some(ticket)) else { return; };
    let Some(tag) = next_tag() else { return; };
    COPY_REQUEST.set(None);
    VIEW_REQUEST.set(Some(tag));
    let verified = verify_room(scope).await;
    if VIEW_REQUEST.get() != Some(tag) || current(Some(ticket)).is_none() { return; }
    if !verified { return stop(); }
    mark_verified(ticket);
    PANEL.take();
    match mount(ticket, tag, view) {
        Ok(panel) if VIEW_REQUEST.get() == Some(tag) && current(Some(ticket)).is_some() => PANEL.set(Some(panel)),
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher le journal dans ce client."),
    }
}

async fn copy_member(ticket: u32, tag: u32) {
    if COPY_REQUEST.get().is_some() || VIEW_REQUEST.get() != Some(tag) { return; }
    let Some((_, scope, _)) = current(Some(ticket)) else { return; };
    let Some(rows) = PANEL.with_borrow(|slot| {
        slot.as_ref().filter(|panel| panel.tag == tag && panel.ticket == ticket && !panel.rows.is_empty())
            .map(|panel| panel.rows.clone())
    }) else { return; };
    COPY_REQUEST.set(Some(tag));
    let here = || COPY_REQUEST.get() == Some(tag) && VIEW_REQUEST.get() == Some(tag)
        && current(Some(ticket)).is_some_and(|(_, active, _)| active == scope)
        && PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|panel| panel.tag == tag && panel.ticket == ticket));
    let member = async {
        if !verify_room(scope).await || !here() { return None; }
        let retained = SESSION.with_borrow(|slot| {
            let session = slot.as_ref().filter(|session| session.ticket == ticket)?;
            Some(rows.iter().enumerate().filter(|(_, row)| session.journal.member_for_sequence(row.sequence).is_some())
                .collect::<Vec<_>>())
        })?;
        if retained.is_empty() { return None; }
        let mut choices = retained.iter().map(|(index, row)| {
            choice(&format!("{} · {} · {}", index + 1, row.description, row.time))
        }).collect::<Vec<_>>();
        choices.push(choice("Annuler"));
        let index = choose(Some(COPY_TITLE.to_owned()), None, choices).await? as usize;
        let (_, selected) = retained.get(index)?;
        if !here() || !verify_room(scope).await || !here() { return None; }
        SESSION.with_borrow(|slot| {
            slot.as_ref().filter(|session| session.ticket == ticket)?
                .journal.member_for_sequence(selected.sequence)
        })
    }.await;
    if COPY_REQUEST.get() == Some(tag) { COPY_REQUEST.set(None); }
    if let Some(member) = member {
        copy(&member.to_string());
        toast("Identifiant du membre copié.");
    }
}

pub(super) async fn ui_event(tag: u32, event: UiEvent) {
    let Some((base, offset, ticket)) = PANEL.with_borrow(|slot| {
        let panel = slot.as_ref()?;
        let offset = tag.checked_sub(panel.tag).filter(|offset| *offset < TAG_STRIDE)?;
        Some((panel.tag, offset, panel.ticket))
    }) else { return; };
    if current(Some(ticket)).is_none() { return; }
    if offset == 0 && matches!(event, UiEvent::Dismissed) {
        VIEW_REQUEST.set(None);
        COPY_REQUEST.set(None);
        PANEL.take();
        return;
    }
    if VIEW_REQUEST.get() != Some(base) { return; }
    if offset == STOP && matches!(event, UiEvent::Press) { return stop(); }
    if offset == COPY_MEMBER && matches!(event, UiEvent::Press) { return copy_member(ticket, base).await; }
    let view = PANEL.with_borrow_mut(|slot| {
        let panel = slot.as_mut().filter(|panel| panel.tag == base)?;
        let mut view = panel.view.clone();
        match (offset, event) {
            (SEARCH, UiEvent::Input(value)) => {
                panel.draft = search(value);
                return None;
            }
            (SEARCH, UiEvent::Submit(value)) => { view.search = search(value)?; view.page = 0; }
            (APPLY_SEARCH, UiEvent::Press) => {
                let Some(draft) = panel.draft.clone() else {
                    toast("Saisis une recherche sur une seule ligne, de 128 octets maximum.");
                    return None;
                };
                view.search = draft;
                view.page = 0;
            }
            (RESET_SEARCH, UiEvent::Press) => { view.search.clear(); view.page = 0; }
            (PREVIOUS, UiEvent::Press) => view.page = view.page.saturating_sub(1),
            (NEXT, UiEvent::Press) => view.page = view.page.saturating_add(1),
            (REFRESH, UiEvent::Press) => {}
            (filter, UiEvent::Press) if (FIRST_FILTER..FIRST_FILTER + FILTERS.len() as u32).contains(&filter) => {
                view.filter = FILTERS[(filter - FIRST_FILTER) as usize].0;
                view.page = 0;
            }
            _ => return None,
        }
        Some(view)
    });
    if let Some(view) = view { show(ticket, view).await; }
}
