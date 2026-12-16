/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell as LocalCell, RefCell};
use std::collections::BTreeMap;
use std::rc::{Rc, Weak};

use crate::{
    plugin::exports::sunbird::plugin::ui_handler::Event,
    plugin::sunbird::plugin::{
        gateway::{Filter, Payload, Subscription, subscribe},
        host::{current_user, defer, now, sleep},
        json::Kind as JsonKind,
        settings::{Kind as SettingKind, Spec, SwitchSpec, Value, get},
        stores::{Cell, sql},
        ui::{Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, Mounted,
            Node, Space, Stack, Text, TextStyle, UiError, choose, copy, open_dialog, toast},
    },
    relations::{Change, Entry, Journal, Kind, MAX_RELATIONS, Relation},
    timeline::Event as TimelineEvent,
    timestamp::current_civil_time,
};
use sunbird_sdk::Event as GatewayEvent;

pub(crate) const ENABLED: &str = "eventLogsRelationshipsEnabled";
pub(crate) const OPEN: &str = "eventLogsRelationshipsOpen";
pub(crate) const WATCH: u32 = u32::MAX - 1;
pub(crate) const SIGNAL: u32 = u32::MAX - 2;
const TITLE: &str = "Journal de mes relations Discord";
const LIFETIME: u64 = 30 * 60_000;
const PAGE_SIZE: usize = 6;
const QUERY: &str = include_str!("relations.sql");
const PREVIOUS: u32 = 1;
const NEXT: u32 = 2;
const REFRESH: u32 = 3;
const STOP: u32 = 4;
const FILTER_OFFSET: u32 = 5;
const FILTER_END: u32 = FILTER_OFFSET + GROUPS.len() as u32 - 1;
const COPY_OFFSET: u32 = FILTER_END + 1;
const COPY_END: u32 = COPY_OFFSET + PAGE_SIZE as u32 - 1;
const PANEL_TAGS: u32 = COPY_END + 1;
const NONE: &str = "Aucun changement confirmé pour cette sélection.";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Group { All, Friends, Requests, Blocks }

const GROUPS: [(Group, &str); 4] = [
    (Group::All, "Toutes"), (Group::Friends, "Amis"), (Group::Requests, "Demandes"), (Group::Blocks, "Blocages"),
];

impl Group {
    fn accepts(self, kind: Kind) -> bool {
        self == Self::All || self == match kind {
            Kind::Friend => Self::Friends,
            Kind::Block => Self::Blocks,
            Kind::Incoming | Kind::Outgoing => Self::Requests,
        }
    }
}

struct Session {
    owner: u64,
    ticket: u64,
    expires: u64,
    group: Group,
    journal: Journal,
    _subscriptions: Vec<Subscription>,
}

struct Panel {
    tag: u32,
    page: usize,
    ticket: u64,
    // Keep button targets tied to the rendered rows without retaining evicted entries.
    rows: Vec<Weak<Entry>>,
    _mount: Mounted,
}

thread_local! {
    static EXPECTED: LocalCell<Option<u64>> = const { LocalCell::new(None) };
    static REVISION: LocalCell<u64> = const { LocalCell::new(0) };
    static NEXT_TAG: LocalCell<u32> = const { LocalCell::new(0x8000_0000) };
    static ASKING: LocalCell<Option<u64>> = const { LocalCell::new(None) };
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    static PANEL: RefCell<Option<Panel>> = const { RefCell::new(None) };
}

pub(crate) fn settings() -> [Spec; 2] {
    [
        Spec { key: ENABLED.to_owned(), title: "Autoriser un journal local de mes relations Discord".to_owned(),
            description: None, kind: SettingKind::Switch(SwitchSpec { default: false, holds: None }) },
        Spec { key: OPEN.to_owned(), title: TITLE.to_owned(), description: None, kind: SettingKind::Button(None) },
    ]
}

fn foreground() -> Option<u64> {
    let owner = current_user().filter(|&owner| owner != 0)?;
    (matches!(get(ENABLED), Value::Switch(true)) && EXPECTED.get().is_none_or(|expected| expected == owner)
        && current_user() == Some(owner)).then_some(owner)
}

pub(crate) fn stop() {
    ASKING.set(None);
    PANEL.take();
    SESSION.take();
}

pub(crate) fn account_switched(account: u64) {
    EXPECTED.set(Some(account));
    stop();
}

pub(super) fn timeline(owner: u64, entries: &mut Vec<TimelineEvent>) {
    let Some((verified, ticket, _)) = current(None) else { return; };
    if verified != owner { return; }
    SESSION.with_borrow(|slot| {
        if let Some(session) = slot.as_ref().filter(|session| session.ticket == ticket) {
            entries.extend(session.journal.entries.iter().map(|row| TimelineEvent::Relationship {
                ticket, entry: row.entry.as_ref().clone(), displayed: Rc::downgrade(&row.entry), unread: row.unread,
            }));
        }
    });
}

pub(super) fn timeline_current(owner: u64, ticket: u64, displayed: &Weak<Entry>) -> bool {
    current(Some(ticket)).is_some_and(|(active, _, _)| active == owner)
        && SESSION.with_borrow(|slot| {
            slot.as_ref().is_some_and(|session| session.journal.displayed_user(displayed).is_some())
        })
}

pub(super) fn mark_read(owner: u64, ticket: u64, displayed: &Weak<Entry>) {
    if current(Some(ticket)).is_some_and(|(active, _, _)| active == owner) {
        SESSION.with_borrow_mut(|slot| {
            if let Some(session) = slot.as_mut() { session.journal.mark_read(displayed); }
        });
    }
}

fn current(get_ticket: Option<u64>) -> Option<(u64, u64, u64)> {
    let (owner, ticket, expires) = SESSION.with_borrow(|slot| {
        let session = slot.as_ref()?;
        Some((session.owner, session.ticket, session.expires))
    })?;
    if get_ticket.is_some_and(|expected| expected != ticket) { return None; }
    if foreground() != Some(owner) || now() >= expires {
        stop();
        return None;
    }
    Some((owner, ticket, expires))
}

fn id(value: &str) -> Option<u64> {
    let num = value.parse::<u64>().ok()?;
    (num >= 10_000_000_000_000_000 && num.to_string() == value).then_some(num)
}

fn safe_name(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty() && value.chars().count() <= 80 && value.chars().all(|ch| {
        !ch.is_control() && !matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    })).then(|| value.to_owned())
}

async fn read(owner: u64, exact: Option<u64>) -> Option<(usize, BTreeMap<u64, Relation>)> {
    let owner_text = owner.to_string();
    let target = exact.map_or_else(String::new, |user| user.to_string());
    let result = sql(QUERY.to_owned(), vec![owner_text.clone(), target]).await.ok()?;
    let (header, rows) = result.rows.split_first()?;
    let [Cell::Text(account), Cell::Integer(count), Cell::Null, Cell::Null, Cell::Null] = header.as_slice() else { return None; };
    let count = usize::try_from(*count).ok()?;
    if account != &owner_text || count > exact.map_or(MAX_RELATIONS, |_| 1) || rows.len() > count { return None; }
    let mut relations = BTreeMap::new();
    for row in rows {
        let [Cell::Null, Cell::Null, Cell::Text(user), Cell::Integer(kind), label] = row.as_slice() else { return None; };
        let user = id(user)?;
        if user == owner || exact.is_some_and(|target| target != user) { return None; }
        let name = match label { Cell::Text(name) => safe_name(name), Cell::Null => None, _ => return None };
        if relations.insert(user, Relation { kind: Kind::decode(*kind)?, name }).is_some() { return None; }
    }
    Some((count, relations))
}

fn line(tag: u32, value: String, style: TextStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Text(Text { value, style, color: None }))
}

fn button(tag: u32, label: &str, active: bool) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button {
        label: label.to_owned(), icon: None, style: ButtonStyle::Ghost, active, disabled: false,
    }))
}

fn show(page: usize) {
    let Some((_, ticket, _)) = current(None) else { return; };
    let Some((group, pages, page, entries)) = SESSION.with_borrow(|slot| {
        let session = slot.as_ref()?;
        let visible = session.journal.entries.iter().map(|row| &row.entry).filter(|entry| session.group.accepts(entry.relation.kind));
        let pages = visible.clone().count().div_ceil(PAGE_SIZE).max(1);
        let page = page.min(pages - 1);
        let entries = visible.skip(page * PAGE_SIZE).take(PAGE_SIZE).cloned().collect::<Vec<_>>();
        Some((session.group, pages, page, entries))
    }) else { return; };
    let tag = NEXT_TAG.get();
    let Some(next) = tag.checked_add(PANEL_TAGS).filter(|next| *next < SIGNAL) else { return; };
    NEXT_TAG.set(next);
    PANEL.take();
    let mount = (|| {
        let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
        let filters = Node::create(tag, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: true }))?;
        for (index, (choice, label)) in GROUPS.into_iter().enumerate() {
            filters.insert(&button(tag + FILTER_OFFSET + index as u32, label, choice == group)?, None);
        }
        root.insert(&filters, None);
        if entries.is_empty() {
            root.insert(&line(tag, NONE.to_owned(), TextStyle::Muted)?, None);
        }
        for (index, entry) in entries.iter().enumerate() {
            let time = current_civil_time(entry.at, 0).map(|time| format!("{time} UTC")).unwrap_or_default();
            let user = entry.relation.name.clone().unwrap_or_else(|| entry.user.to_string());
            let label = entry.relation.kind.label(entry.removed);
            let row = Node::create(tag, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: true }))?;
            row.insert(&line(tag, format!("{label} · {user} · {time}"), TextStyle::Body)?, None);
            row.insert(&button(tag + COPY_OFFSET + index as u32, "Copier l’identifiant", false)?, None);
            root.insert(&row, None);
        }
        let controls = Node::create(tag, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: true }))?;
        if page > 0 { controls.insert(&button(tag + PREVIOUS, "Précédent", false)?, None); }
        if page + 1 < pages { controls.insert(&button(tag + NEXT, "Suivant", false)?, None); }
        controls.insert(&button(tag + REFRESH, "Actualiser", false)?, None);
        controls.insert(&button(tag + STOP, "Arrêter et effacer", false)?, None);
        root.insert(&controls, None);
        open_dialog(&Dialog {
            title: TITLE.to_owned(), subtitle: Some(format!("Suivi en mémoire · Page {} sur {pages}", page + 1)),
            size: DialogSize::Medium,
        }, &root, None)
    })();
    match mount {
        Ok(dialog) if current(Some(ticket)).is_some() => PANEL.set(Some(Panel {
            tag, page, ticket, rows: entries.iter().map(Rc::downgrade).collect(), _mount: dialog,
        })),
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher le journal des relations."),
    }
}

pub(crate) async fn open() {
    let Some(owner) = foreground() else { return toast("Active le journal pour le compte Discord affiché."); };
    if current(None).is_some() { return show(0); }
    if ASKING.get().is_some() { return; }
    let Some(ticket) = REVISION.get().checked_add(1) else { return; };
    REVISION.set(ticket);
    ASKING.set(Some(ticket));
    let choice = choose(Some(TITLE.to_owned()), Some(
        "Suivre pendant 30 minutes les changements de tes amis, demandes et blocages ? Le journal reste en mémoire.".to_owned(),
    ), vec![
        Choice { label: "Démarrer le journal".to_owned(), icon: None, danger: false },
        Choice { label: "Annuler".to_owned(), icon: None, danger: false },
    ]).await;
    if ASKING.get() != Some(ticket) { return; }
    if choice != Some(0) || foreground() != Some(owner) {
        ASKING.set(None);
        return;
    }
    let baseline = read(owner, None).await;
    if ASKING.get() != Some(ticket) { return; }
    ASKING.set(None);
    if foreground() != Some(owner) { return; }
    let Some((_, baseline)) = baseline else { return toast("Le cache de ce compte n’a pas pu être vérifié."); };
    let filters = Filter { channel: None, guild: None, author: None };
    let subscriptions = [GatewayEvent::RelationshipAdd, GatewayEvent::RelationshipUpdate, GatewayEvent::RelationshipRemove].into_iter()
        .filter_map(|name| subscribe(SIGNAL, name.name(), filters).ok()).collect::<Vec<_>>();
    if subscriptions.is_empty() { return toast("Ce client ne fournit pas les événements des relations à Sunbird."); }
    let Some(expires) = now().checked_add(LIFETIME) else { return; };
    SESSION.set(Some(Session { owner, ticket, expires, group: Group::All, journal: Journal::new(baseline),
        _subscriptions: subscriptions }));
    defer(WATCH, ticket);
    show(0);
}

pub(crate) async fn watch(ticket: u64) {
    if let Some((_, _, expires)) = current(Some(ticket)) {
        sleep(expires.saturating_sub(now()).clamp(1, 1_000) as u32).await;
        if current(Some(ticket)).is_some() { defer(WATCH, ticket); }
    }
}

pub(crate) async fn observe(payload: &Payload) {
    let Some((owner, ticket, _)) = current(None) else { return; };
    let json = payload.json();
    let Some(user) = json.get("id").and_then(|value| value.text()).and_then(|value| id(&value)) else { return; };
    if user == owner || json.get("user").is_some_and(|nested| !matches!(nested.kind(), JsonKind::Null)
        && nested.get("id").and_then(|value| value.text()).and_then(|value| id(&value)) != Some(user)) { return; }
    let kind = match json.get("type") {
        Some(value) if !matches!(value.kind(), JsonKind::Null) => {
            if !matches!(value.kind(), JsonKind::Number) { return; }
            let Some(kind) = value.integer().and_then(Kind::decode) else { return; };
            Some(kind)
        }
        _ => None,
    };
    let change = match (payload.event().as_str(), kind) {
        ("RELATIONSHIP_REMOVE", kind) => Change::Removed(kind),
        ("RELATIONSHIP_ADD" | "RELATIONSHIP_UPDATE", Some(kind)) => Change::Added(kind),
        _ => return,
    };
    let token = SESSION.with_borrow_mut(|slot| slot.as_mut()?.journal.begin(user, &change));
    let Some(token) = token else { return; };
    let pending = || current(Some(ticket)).is_some()
        && SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| session.journal.pending(user, token)));
    let at = now();
    let mut result = read(owner, Some(user)).await;
    if !pending() { return; }
    let confirms = |result: &Option<(usize, BTreeMap<u64, Relation>)>| match (&change, result) {
        (Change::Removed(_), Some((0, _))) => true,
        (Change::Added(kind), Some((1, relations))) => relations.get(&user).is_some_and(|relation| relation.kind == *kind),
        _ => false,
    };
    if !confirms(&result) {
        sleep(125).await;
        if !pending() { return; }
        result = read(owner, Some(user)).await;
        if !pending() { return; }
    }
    SESSION.with_borrow_mut(|slot| {
        if let Some(session) = slot.as_mut() {
            session.journal.apply(user, token, change, at, result.map(|(count, mut rows)| (count, rows.remove(&user))));
        }
    });
}

pub(crate) fn ui_event(tag: u32, event: Event) {
    let Some((offset, page, ticket, displayed)) = PANEL.with_borrow(|slot| {
        let panel = slot.as_ref()?;
        let offset = tag.checked_sub(panel.tag).filter(|offset| *offset < PANEL_TAGS)?;
        let displayed = offset.checked_sub(COPY_OFFSET).and_then(|index| panel.rows.get(index as usize)).cloned();
        Some((offset, panel.page, panel.ticket, displayed))
    }) else { return; };
    if current(Some(ticket)).is_none() { return; }
    if offset == 0 && matches!(&event, Event::Dismissed) { PANEL.take(); }
    if !matches!(&event, Event::Press) { return; }
    match offset {
        PREVIOUS => show(page.saturating_sub(1)),
        NEXT => show(page + 1),
        REFRESH => show(0),
        STOP => stop(),
        FILTER_OFFSET..=FILTER_END => {
            if let Some((group, _)) = GROUPS.get((offset - FILTER_OFFSET) as usize) {
                SESSION.with_borrow_mut(|slot| {
                    if let Some(session) = slot.as_mut() { session.group = *group; }
                });
                show(0);
            }
        }
        COPY_OFFSET..=COPY_END => {
            let Some(displayed) = displayed else { return; };
            let Some(user) = SESSION.with_borrow(|slot| slot.as_ref()?.journal.displayed_user(&displayed)) else { return; };
            copy(&user.to_string());
            toast("Identifiant copié.");
        }
        _ => {}
    }
}
