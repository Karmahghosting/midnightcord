/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell as LocalCell, RefCell};

use crate::{
    mentions::{Position, Scope},
    plugin::{cached_scope, exports::sunbird::plugin::ui_handler::Event as UiEvent},
    timeline::Event as TimelineEvent,
    timeouts::{Deadline, Entry, Journal, Kind, LIFETIME, PAGE_SIZE},
    timestamp::current_civil_time,
};
use crate::plugin::sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, now, sleep},
    json::{Kind as JsonKind, Value as JsonValue},
    settings::{Kind as SettingKind, Spec, SwitchSpec, Value, get},
    stores::{Cell, sql},
    ui::{
        Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, Mounted, Node, Space,
        Stack, Text, TextStyle, UiError, choose, current_place, open_dialog, toast,
    },
};
use sunbird_sdk::Event;

pub(super) const ENABLED: &str = "eventLogsTimeoutsEnabled";
pub(super) const OPEN: &str = "eventLogsTimeoutsOpen";
pub(super) const FIRST_TAG: u32 = 0x4000_0000;
const END_TAG: u32 = 0x8000_0000;
pub(super) const WATCH: u32 = END_TAG - 1;
pub(super) const DRAIN: u32 = END_TAG - 2;
const TITLE: &str = "Journal de mes exclusions temporaires";
const PREVIOUS: u32 = 1;
const NEXT: u32 = 2;
const REFRESH: u32 = 3;
const STOP: u32 = 4;
const CLEAR: u32 = 5;
const FIRST_FILTER: u32 = 6;
const TAG_STRIDE: u32 = 16;
const VERIFY_INTERVAL: u64 = 5_000;
const MIN_ID: u64 = 10_000_000_000_000_000;
const FILTERS: [(Option<Kind>, &str); 4] = [
    (None, "Toutes"), (Some(Kind::Started), "Applications"), (Some(Kind::Changed), "Changements"),
    (Some(Kind::Lifted), "Levées"),
];
const VERIFY_ROOM: &str = concat!(
    include_str!("../../message-logger-native/src/scope.sql"),
    "SELECT 1 FROM scope WHERE ?3 <> ''",
);
const WITNESS: &str = concat!(
    include_str!("../../message-logger-native/src/scope.sql"),
    include_str!("timeout-witness.sql"),
);

struct Session {
    ticket: u32,
    scope: Scope,
    expires: u64,
    verified_at: u64,
    filter: Option<Kind>,
    journal: Journal,
    _subscription: Subscription,
}

#[derive(Clone, Copy)]
struct Starting {
    ticket: u32,
    scope: Scope,
    changed: bool,
}

struct Panel {
    tag: u32,
    ticket: u32,
    page: usize,
    filtered_ids: Vec<u64>,
    _mount: Mounted,
}

thread_local! {
    static EXPECTED: LocalCell<Option<u64>> = const { LocalCell::new(None) };
    static NEXT_TAG: LocalCell<u32> = const { LocalCell::new(FIRST_TAG) };
    static CONSENT: LocalCell<Option<u32>> = const { LocalCell::new(None) };
    static STARTING: LocalCell<Option<Starting>> = const { LocalCell::new(None) };
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    static PANEL: RefCell<Option<Panel>> = const { RefCell::new(None) };
    static VIEW_REQUEST: LocalCell<Option<u32>> = const { LocalCell::new(None) };
    static ERASING: LocalCell<Option<u32>> = const { LocalCell::new(None) };
}

pub(super) fn owns(tag: u32) -> bool { (FIRST_TAG..END_TAG).contains(&tag) }

pub(super) fn settings() -> [Spec; 2] {
    [
        Spec {
            key: ENABLED.to_owned(), title: "Autoriser un journal local de mes exclusions temporaires".to_owned(),
            description: None, kind: SettingKind::Switch(SwitchSpec { default: false, holds: None }),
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
    STARTING.set(None);
    VIEW_REQUEST.set(None);
    ERASING.set(None);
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
            entries.extend(session.journal.entries(None).map(|entry| TimelineEvent::Timeout(ticket, scope, entry)));
        }
    });
}

pub(super) fn timeline_current(ticket: u32, scope: Scope, entry: Entry) -> bool {
    current(Some(ticket)).is_some_and(|(_, active, _)| active == scope)
        && SESSION.with_borrow(|slot| slot.as_ref()
            .is_some_and(|session| session.journal.entries(None).any(|row| row == entry)))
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

async fn read_timeout(scope: Scope) -> Option<Deadline> {
    let result = sql(WITNESS.to_owned(), args(scope)).await.ok()?;
    let [row] = result.rows.as_slice() else { return None; };
    match row.as_slice() {
        [Cell::Text(kind), Cell::Null] if kind == "null" => Some(Deadline::Clear),
        [Cell::Text(kind), Cell::Text(value)] if kind == "text" => Deadline::parse(value),
        _ => None,
    }
}

fn mark_verified(ticket: u32) {
    SESSION.with_borrow_mut(|slot| {
        if let Some(session) = slot.as_mut().filter(|session| session.ticket == ticket) {
            session.verified_at = now();
        }
    });
}

fn line(tag: u32, text: String, style: TextStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Text(Text { value: text, style, color: None }))
}

fn button(tag: u32, text: &str, style: ButtonStyle, active: bool) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button {
        label: text.to_owned(), icon: None, style, active, disabled: false,
    }))
}

fn choice(label: &str) -> Choice { Choice { label: label.to_owned(), icon: None, danger: false } }

fn utc(at: u64) -> String {
    current_civil_time(at, 0).map(|time| format!("{time}:{:02} UTC", at / 1000 % 60))
        .unwrap_or_else(|| "Date indisponible".to_owned())
}

fn entry_text(entry: Entry) -> String {
    let mut label = format!("{} · {}", entry.kind.label(), utc(entry.at));
    if let Deadline::At(end) = entry.deadline {
        label.push_str(&format!("\nÉchéance · {}", utc(end)));
    }
    label
}

async fn show(ticket: u32, requested_page: usize) {
    let Some((_, scope, _)) = current(Some(ticket)) else { return; };
    let Some(tag) = next_tag() else { return; };
    VIEW_REQUEST.set(Some(tag));
    let verified = verify_room(scope).await;
    if VIEW_REQUEST.get() != Some(tag) || current(Some(ticket)).is_none() { return; }
    if !verified { return stop(); }
    mark_verified(ticket);
    let Some((filter, entries)) = SESSION.with_borrow(|slot| {
        let session = slot.as_ref()?;
        Some((session.filter, session.journal.entries(session.filter).collect::<Vec<_>>()))
    }) else { return; };

    let pages = entries.len().div_ceil(PAGE_SIZE).max(1);
    let page = requested_page.min(pages - 1);
    PANEL.take();
    let mount = (|| {
        let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
        let controls = Node::create(tag, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: true }))?;
        for (index, (kind, label)) in FILTERS.iter().enumerate() {
            controls.insert(&button(tag + FIRST_FILTER + index as u32, label, ButtonStyle::Ghost, filter == *kind)?, None);
        }
        root.insert(&controls, None);
        if entries.is_empty() {
            root.insert(&line(tag, "Aucun changement confirmé pour ce filtre.".to_owned(), TextStyle::Muted)?, None);
        }
        for entry in entries.iter().skip(page * PAGE_SIZE).take(PAGE_SIZE) {
            root.insert(&line(tag, entry_text(*entry), TextStyle::Body)?, None);
        }
        if page > 0 { root.insert(&button(tag + PREVIOUS, "Précédent", ButtonStyle::Ghost, false)?, None); }
        if page + 1 < pages { root.insert(&button(tag + NEXT, "Suivant", ButtonStyle::Ghost, false)?, None); }
        root.insert(&button(tag + REFRESH, "Actualiser", ButtonStyle::Ghost, false)?, None);
        if !entries.is_empty() {
            root.insert(&button(tag + CLEAR, "Effacer les événements du filtre", ButtonStyle::Danger, false)?, None);
        }
        root.insert(&button(tag + STOP, "Arrêter et effacer", ButtonStyle::Ghost, false)?, None);
        open_dialog(&Dialog {
            title: TITLE.to_owned(), subtitle: Some(format!("Suivi en mémoire · Page {} sur {pages}", page + 1)),
            size: DialogSize::Medium,
        }, &root, None)
    })();
    match mount {
        Ok(dialog) if VIEW_REQUEST.get() == Some(tag) && current(Some(ticket)).is_some() => {
            let filtered_ids = entries.iter().map(|entry| entry.id).collect();
            PANEL.set(Some(Panel { tag, ticket, page, filtered_ids, _mount: dialog }));
        }
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher le journal des exclusions temporaires."),
    }
}

pub(super) async fn open() {
    if let Some((ticket, _, _)) = current(None) { return show(ticket, 0).await; }
    if CONSENT.get().is_some() { return; }
    let Some(selected) = position() else {
        return toast("Active le journal puis ouvre un salon textuel de serveur.");
    };
    let Some(ticket) = next_tag() else { return; };
    CONSENT.set(Some(ticket));
    let outcome = start(ticket, selected).await;
    if CONSENT.get() == Some(ticket) { CONSENT.set(None); }
    if let Err(message) = outcome { toast(message); }
}

async fn start(ticket: u32, selected: Position) -> Result<(), &'static str> {
    let selected_here = || CONSENT.get() == Some(ticket) && position() == Some(selected);
    let cached = cached_scope(selected).await;
    if !selected_here() { return Ok(()); }
    let Some(scope) = cached else { return Err("Le salon textuel du compte actif n’a pas pu être vérifié."); };
    let still_selected = || CONSENT.get() == Some(ticket) && scope.accepts(position());
    let verified = verify_room(scope).await;
    if !still_selected() { return Ok(()); }
    if !verified { return Err("Le salon textuel du compte actif n’a pas pu être vérifié."); }
    let answer = choose(Some(TITLE.to_owned()), Some(
        "Suivre pendant 30 minutes les changements de tes exclusions temporaires dans ce serveur ? Le journal reste en mémoire et s’efface si tu quittes le salon ou changes de compte.".to_owned(),
    ), vec![choice("Démarrer le journal"), choice("Annuler")]).await;
    if answer != Some(0) || !still_selected() { return Ok(()); }
    let filter = Filter { channel: None, guild: Some(scope.guild), author: None };
    let subscription = subscribe(ticket, Event::GuildMemberUpdate.name(), filter)
        .map_err(|_| "Ce client ne fournit pas les changements de membre à Sunbird.")?;
    STARTING.set(Some(Starting { ticket, scope, changed: false }));
    let baseline = read_timeout(scope).await;
    let Some(starting) = STARTING.get().filter(|starting| starting.ticket == ticket) else { return Ok(()); };
    STARTING.set(None);
    if !still_selected() { return Ok(()); }
    let Some(baseline) = baseline else { return Err("Sunbird ne peut pas vérifier l’état de ton compte dans ce serveur."); };
    let at = now();
    let Some(expires) = at.checked_add(LIFETIME) else { return Ok(()); };
    let mut journal = Journal::new(at, baseline);
    if starting.changed { journal.invalidate_baseline(); }
    SESSION.set(Some(Session {
        ticket, scope, expires, verified_at: at, filter: None, journal, _subscription: subscription,
    }));
    defer(WATCH, u64::from(ticket));
    show(ticket, 0).await;
    Ok(())
}

fn observed_timeout(scope: Scope, payload: &Payload) -> Option<Option<Deadline>> {
    if payload.event() != Event::GuildMemberUpdate.name() || payload.guild() != Some(scope.guild) { return None; }
    let json = payload.json();
    let guild = scope.guild.to_string();
    if json.get("guild_id").is_none_or(|value| {
        value.kind() != JsonKind::Text || value.text().as_deref() != Some(guild.as_str())
    }) { return None; }
    let owner = scope.account.to_string();
    let user_id = json.get("user_id");
    let user = json.get("user");
    let nested = user.as_ref().and_then(|value| value.get("id"));
    let matches_owner = |value: &JsonValue| {
        value.kind() == JsonKind::Text && value.text().as_deref() == Some(owner.as_str())
    };
    if user_id.as_ref().is_some_and(|value| !matches_owner(value))
        || user.as_ref().is_some_and(|value| value.kind() != JsonKind::Object || nested.is_none())
        || nested.as_ref().is_some_and(|value| !matches_owner(value))
        || (user_id.is_none() && nested.is_none())
    {
        return None;
    }
    let raw = json.get("communication_disabled_until")?;
    Some(match raw.kind() {
        JsonKind::Null => Some(Deadline::Clear),
        JsonKind::Text => raw.text().as_deref().and_then(Deadline::parse),
        _ => None,
    })
}

pub(super) fn observe(ticket: u32, payload: &Payload) {
    let Some((_, scope, _)) = current(Some(ticket)) else {
        if let Some(starting) = STARTING.get().filter(|starting| {
            starting.ticket == ticket && CONSENT.get() == Some(ticket) && starting.scope.accepts(position())
        }) {
            if observed_timeout(starting.scope, payload).is_some() {
                STARTING.set(Some(Starting { changed: true, ..starting }));
            }
        }
        return;
    };
    let Some(event) = observed_timeout(scope, payload) else { return; };
    let Some(deadline) = event else {
        SESSION.with_borrow_mut(|slot| {
            if let Some(session) = slot.as_mut().filter(|session| session.ticket == ticket) {
                session.journal.invalidate_baseline();
            }
        });
        return;
    };
    let scheduled = SESSION.with_borrow_mut(|slot| {
        slot.as_mut().is_some_and(|session| session.ticket == ticket && session.journal.offer(deadline, now()))
    });
    if scheduled { defer(DRAIN, u64::from(ticket)); }
}

pub(super) async fn drain(ticket: u32) {
    while let Some((_, scope, _)) = current(Some(ticket)) {
        let reading = SESSION.with_borrow_mut(|slot| slot.as_mut()?.journal.begin());
        let Some(reading) = reading else { return; };
        let pending = || current(Some(ticket)).is_some() && SESSION.with_borrow(|slot| {
            slot.as_ref().is_some_and(|session| session.journal.pending(reading))
        });
        let may_retry = || SESSION.with_borrow(|slot| {
            slot.as_ref().is_some_and(|session| session.journal.may_retry(reading))
        });
        let mut witness = read_timeout(scope).await;
        if !pending() { return; }
        if witness != Some(reading.deadline()) && may_retry() {
            sleep(125).await;
            if !pending() { return; }
            if may_retry() { witness = read_timeout(scope).await; }
            if !pending() { return; }
        }
        if witness.is_some() { mark_verified(ticket); }
        SESSION.with_borrow_mut(|slot| {
            if let Some(session) = slot.as_mut() { session.journal.finish(reading, witness); }
        });
    }
}

pub(super) async fn watch(ticket: u32) {
    let Some((_, scope, expires)) = current(Some(ticket)) else { return; };
    sleep(expires.saturating_sub(now()).clamp(1, 1_000) as u32).await;
    if current(Some(ticket)).is_none() { return; }
    let shown = PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|page| page.ticket == ticket));
    let verify = SESSION.with_borrow(|slot| {
        slot.as_ref().is_some_and(|session| now().saturating_sub(session.verified_at) >= VERIFY_INTERVAL)
    });
    if shown && verify {
        let verified = verify_room(scope).await;
        if current(Some(ticket)).is_none() { return; }
        if !verified { return stop(); }
        mark_verified(ticket);
    }
    drain(ticket).await;
    if current(Some(ticket)).is_some() { defer(WATCH, u64::from(ticket)); }
}

async fn clear(ticket: u32, tag: u32) {
    if ERASING.get().is_some() || VIEW_REQUEST.get() != Some(tag) { return; }
    let Some((_, scope, _)) = current(Some(ticket)) else { return; };
    let Some(ids) = PANEL.with_borrow(|slot| {
        slot.as_ref().filter(|view| view.tag == tag).map(|view| view.filtered_ids.clone())
    }) else { return; };
    if ids.is_empty() { return; }
    ERASING.set(Some(tag));
    let still_shown = || VIEW_REQUEST.get() == Some(tag) && ERASING.get() == Some(tag)
        && current(Some(ticket)).is_some() && PANEL.with_borrow(|slot| slot.as_ref().is_some_and(|view| view.tag == tag));
    let verified = verify_room(scope).await;
    if !verified && still_shown() { return stop(); }
    let mut clear = false;
    if verified && still_shown() {
        let answer = choose(Some("Effacer les événements du filtre".to_owned()), Some(
            "Effacer les événements déjà présents dans cette sélection ? Le suivi reste actif.".to_owned(),
        ), vec![choice("Effacer ces événements"), choice("Annuler")]).await;
        if answer == Some(0) && still_shown() {
            let verified = verify_room(scope).await;
            if !verified && still_shown() { return stop(); }
            clear = verified && still_shown();
        }
    }
    if ERASING.get() == Some(tag) { ERASING.set(None); }
    if !clear { return; }
    mark_verified(ticket);
    SESSION.with_borrow_mut(|slot| {
        if let Some(session) = slot.as_mut() { session.journal.erase(&ids); }
    });
    show(ticket, 0).await;
}

pub(super) async fn ui_event(tag: u32, event: UiEvent) {
    let Some((base, offset, ticket, page)) = PANEL.with_borrow(|slot| {
        let panel = slot.as_ref()?;
        let offset = tag.checked_sub(panel.tag).filter(|offset| *offset < TAG_STRIDE)?;
        Some((panel.tag, offset, panel.ticket, panel.page))
    }) else { return; };
    if current(Some(ticket)).is_none() { return; }
    if offset == 0 && matches!(event, UiEvent::Dismissed) {
        VIEW_REQUEST.set(None);
        ERASING.set(None);
        PANEL.take();
        return;
    }
    if VIEW_REQUEST.get() != Some(base) || !matches!(event, UiEvent::Press) || ERASING.get().is_some() { return; }
    match offset {
        PREVIOUS => show(ticket, page.saturating_sub(1)).await,
        NEXT => show(ticket, page + 1).await,
        REFRESH => show(ticket, page).await,
        STOP => stop(),
        CLEAR => clear(ticket, base).await,
        FIRST_FILTER.. if offset < FIRST_FILTER + FILTERS.len() as u32 => {
            let (kind, _) = FILTERS[(offset - FIRST_FILTER) as usize];
            SESSION.with_borrow_mut(|slot| {
                if let Some(session) = slot.as_mut() { session.filter = kind; }
            });
            show(ticket, 0).await;
        }
        _ => {}
    }
}
