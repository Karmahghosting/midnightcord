/* Midnightcord port of the EventLogs mentions journal. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::member_plugin as members;
use crate::mentions::{Entry, Kind, LoggedEntry, Position, Scope, Session, SourceAction, SourceRequest, valid_edit_timestamp};
use crate::relationship_plugin as relationships;
use crate::timeout_plugin as timeouts;
use crate::timestamp::current_civil_time;
use crate::{timeline::Event as TimelineEvent, timeline_plugin as timeline};
use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::Kind as JsonKind,
    settings::{Kind as SettingKind, Spec, SwitchSpec, Value, define, get},
    stores::{Cell as StoreCell, sql},
    types::Place,
    ui::{
        Action, Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, MessageAction,
        Mounted, Node, Space, Stack, Text, TextStyle, UiError, add_message_action, choose, copy,
        current_place, open_dialog, open_url, toast,
    },
};
use sunbird_sdk::Event;

const ENABLED: &str = "eventLogsMentionsEnabled";
const OPEN: &str = "eventLogsMentionsOpen";
const STOP: &str = "eventLogsMentionsStop";
const TITLE: &str = "Journal des mentions";
const MESSAGE_MENU: u32 = 1;
const PREVIOUS: u32 = 1;
const NEXT: u32 = 2;
const REFRESH: u32 = 3;
const CLEAR: u32 = 4;
const CLOSE: u32 = 5;
const VIEW_TAGS: u32 = 20;
const ACTIVE_SQL: &str = concat!(
    "WITH active AS (",
    include_str!("../../typing-indicator/src/foreground.sql"),
    include_str!("verify-active.sql"),
);
const MENTION_SQL: &str = include_str!("mention.sql");

thread_local! {
    static ENABLE: Cell<bool> = const { Cell::new(false) };
    static TAG: Cell<u32> = const { Cell::new(32) };
    static CONSENT: Cell<Option<u32>> = const { Cell::new(None) };
    static ACTIVE: RefCell<Option<Active>> = const { RefCell::new(None) };
    static VIEW: RefCell<Option<View>> = const { RefCell::new(None) };
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
}

struct Active {
    tag: u32,
    session: Session,
    _subscriptions: Vec<Subscription>,
}

struct View {
    session: u32,
    tag: u32,
    page: usize,
    entries: Vec<Entry>,
    source: Option<SourceRequest>,
    _dialog: Mounted,
}

enum Witness { Verified(u64), Absent, Unpublished, Rejected }

fn next_tag() -> Option<u32> {
    let tag = TAG.get();
    TAG.set(tag.checked_add(VIEW_TAGS).filter(|next| *next < timeline::FIRST_TAG)?);
    Some(tag)
}

fn position() -> Option<Position> {
    if !ENABLE.get() { return None; }
    let owner = host::current_user().filter(|&id| id != 0)?;
    let place = current_place();
    let channel = place.channel.filter(|&id| id != 0)?;
    (host::current_user() == Some(owner) && place.guild != Some(0))
        .then_some(Position { account: owner, channel, guild: place.guild })
}

fn stop() {
    CONSENT.set(None);
    VIEW.replace(None);
    ACTIVE.replace(None);
}

fn scope_for(tag: u32) -> Option<Scope> {
    let position = position();
    let now = host::now();
    ACTIVE.with_borrow(|slot| {
        let active = slot.as_ref()?;
        (active.tag == tag && active.session.current(position, now)).then_some(active.session.scope)
    })
}

fn log_tag() -> Option<u32> {
    let tag = ACTIVE.with_borrow(|slot| slot.as_ref().map(|active| active.tag));
    tag.filter(|&tag| scope_for(tag).is_some())
}

fn id(text: &str) -> Option<u64> {
    text.parse::<u64>().ok().filter(|&id| id != 0 && id.to_string() == text)
}

pub(super) async fn cached_scope(selected: Position) -> Option<Scope> {
    let rows = sql(ACTIVE_SQL.to_owned(), vec![selected.account.to_string(), selected.channel.to_string()]).await.ok()?;
    let [row] = rows.rows.as_slice() else { return None; };
    let [StoreCell::Text(guild)] = row.as_slice() else { return None; };
    Scope::new(selected, id(guild)?)
}

async fn verified_scope(selected: Position) -> Option<Scope> {
    cached_scope(selected).await.filter(|scope| scope.accepts(position()))
}

async fn read_mention(scope: Scope, message: u64, author: Option<u64>, edited: Option<&str>) -> Witness {
    let args = vec![
        scope.account.to_string(), format!("{:020}:{:020}", scope.guild, scope.channel),
        scope.channel.to_string(), scope.guild.to_string(),
        format!("{:020}:{message:020}", scope.channel), message.to_string(),
        author.map(|value| value.to_string()).unwrap_or_default(), edited.unwrap_or_default().to_owned(),
    ];
    let Ok(result) = sql(MENTION_SQL.to_owned(), args).await else { return Witness::Rejected; };
    let [row] = result.rows.as_slice() else { return Witness::Rejected; };
    match row.as_slice() {
        [StoreCell::Text(state), StoreCell::Text(author)] if state == "verified" => {
            id(author).map_or(Witness::Rejected, Witness::Verified)
        }
        [StoreCell::Text(state), _] if state == "absent" => Witness::Absent,
        [StoreCell::Text(state), _] if state == "unpublished" => Witness::Unpublished,
        _ => Witness::Rejected,
    }
}

pub(super) fn timeline(scope: Scope, entries: &mut Vec<TimelineEvent>) {
    let Some(tag) = log_tag().filter(|&tag| scope_for(tag) == Some(scope)) else { return; };
    ACTIVE.with_borrow(|slot| {
        if let Some(active) = slot.as_ref().filter(|active| active.tag == tag) {
            entries.extend(active.session.timeline_entries().map(|entry| TimelineEvent::Mention(tag, scope, entry)));
        }
    });
}

pub(super) fn timeline_current(tag: u32, scope: Scope, entry: Entry) -> bool {
    scope_for(tag) == Some(scope)
        && ACTIVE.with_borrow(|slot| slot.as_ref().and_then(|active| active.session.find(entry.message)) == Some(entry))
}

pub(super) fn timeline_contains(tag: u32, scope: Scope, entry: LoggedEntry) -> bool {
    scope_for(tag) == Some(scope) && ACTIVE.with_borrow(|slot| {
        slot.as_ref().is_some_and(|active| active.session.timeline_contains(entry))
    })
}

pub(super) fn mark_read(tag: u32, scope: Scope, entry: LoggedEntry) {
    if scope_for(tag) == Some(scope) {
        ACTIVE.with_borrow_mut(|slot| {
            if let Some(active) = slot.as_mut() { active.session.mark_read(entry); }
        });
    }
}

pub(super) async fn timeline_visible(scope: Scope, entry: Entry) -> bool {
    entry.deleted_at.is_some() || source_visible(scope, entry).await
}

pub(super) async fn source_visible(scope: Scope, entry: Entry) -> bool {
    matches!(read_mention(scope, entry.message, Some(entry.author), None).await,
        Witness::Verified(author) if author == entry.author)
}

pub(super) fn permits_source(tag: u32, scope: Scope, request: &SourceRequest) -> bool {
    scope_for(tag) == Some(scope) && ACTIVE.with_borrow(|slot| {
        request.permits(slot.as_ref().and_then(|active| active.session.find(request.message())))
    })
}

fn row(tag: u32, text: &str, style: ButtonStyle, disabled: bool) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button {
        label: text.to_owned(), icon: None, style, active: false, disabled,
    }))
}

fn entry_label(entry: Entry) -> String {
    let date = host::local_offset(entry.at).and_then(|offset| current_civil_time(entry.at, offset))
        .map_or_else(|| "Date locale indisponible".to_owned(), |value| value.to_string());
    let kind = match (entry.kind, entry.deleted_at.is_some()) {
        (_, true) => "Message supprimé",
        (Kind::New, false) => "Nouveau message",
        (Kind::Edited, false) => "Message modifié",
    };
    format!("{date} · {kind} · Auteur {}", entry.author)
}

fn show(tag: u32, request_page: usize) {
    if scope_for(tag).is_none() { return; }
    let Some((page, pages, entries)) = ACTIVE.with_borrow(|slot| {
        let session = &slot.as_ref()?.session;
        let pages = session.page_count();
        let page = request_page.min(pages - 1);
        Some((page, pages, session.page(page).collect::<Vec<_>>()))
    }) else { return; };
    VIEW.replace(None);
    let Some(base) = next_tag() else { return; };
    let mount = (|| {
        let root = Node::create(base, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
        let header = if entries.is_empty() { "Aucune mention vérifiée pour le moment.".to_owned() }
            else { format!("Page {} sur {pages}", page + 1) };
        root.insert(&Node::create(base, &Component::Text(Text { value: header, style: TextStyle::Muted, color: None }))?, None);
        for (index, entry) in entries.iter().copied().enumerate() {
            root.insert(&Node::create(base, &Component::Text(Text {
                value: entry_label(entry), style: TextStyle::Muted, color: None,
            }))?, None);
            if entry.deleted_at.is_some() { continue; }
            let actions = Node::create(base, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: true }))?;
            actions.insert(&row(base + SourceAction::Copy.offset(index), "Copier le lien", ButtonStyle::Secondary, false)?, None);
            actions.insert(&row(base + SourceAction::Open.offset(index), "Ouvrir dans Discord", ButtonStyle::Secondary, false)?, None);
            root.insert(&actions, None);
        }
        if page > 0 { root.insert(&row(base + PREVIOUS, "Page précédente", ButtonStyle::Ghost, false)?, None); }
        if page + 1 < pages { root.insert(&row(base + NEXT, "Page suivante", ButtonStyle::Ghost, false)?, None); }
        root.insert(&row(base + REFRESH, "Actualiser", ButtonStyle::Secondary, false)?, None);
        if !entries.is_empty() { root.insert(&row(base + CLEAR, "Vider le journal", ButtonStyle::Danger, false)?, None); }
        root.insert(&row(base + CLOSE, "Arrêter le suivi", ButtonStyle::Ghost, false)?, None);
        open_dialog(&Dialog {
            title: TITLE.to_owned(), subtitle: Some("Suivi temporaire du salon actif, sans enregistrement du contenu.".to_owned()),
            size: DialogSize::Medium,
        }, &root, None)
    })();
    match mount {
        Ok(dialog) if scope_for(tag).is_some() => {
            VIEW.replace(Some(View { session: tag, tag: base, page, entries, source: None, _dialog: dialog }));
        }
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher le journal dans ce client."),
    }
}

async fn start() {
    if let Some(tag) = log_tag() { return show(tag, 0); }
    if CONSENT.get().is_some() { return; }
    let Some(selected) = position() else {
        toast("Active le journal puis ouvre un salon textuel de serveur.");
        return;
    };
    let Some(tag) = next_tag() else { return; };
    CONSENT.set(Some(tag));
    let scope = verified_scope(selected).await;
    if CONSENT.get() != Some(tag) { return; }
    let Some(scope) = scope else {
        CONSENT.set(None);
        toast("Le salon textuel du compte actif n’a pas pu être vérifié.");
        return;
    };
    let choices = vec![
        Choice { label: "Démarrer le journal".to_owned(), icon: None, danger: false },
        Choice { label: "Annuler".to_owned(), icon: None, danger: false },
    ];
    let choice = choose(Some(TITLE.to_owned()), Some(
        "Pendant 30 minutes, le journal garde l’heure et les identifiants de tes mentions directes vérifiées dans ce salon. Il s’arrête quand tu changes de salon ou de compte.".to_owned(),
    ), choices).await;
    if CONSENT.get() != Some(tag) { return; }
    CONSENT.set(None);
    if choice != Some(0) || !scope.accepts(position()) { return; }
    stop();
    let filter = Filter { channel: Some(scope.channel), guild: Some(scope.guild), author: None };
    let Ok(received) = subscribe(tag, Event::MessageCreate.name(), filter) else {
        toast("Le suivi des mentions n’est pas disponible dans cette version de Sunbird.");
        return;
    };
    let mut subscriptions = vec![received];
    for event in [Event::MessageUpdate, Event::MessageDelete, Event::MessageDeleteBulk] {
        let channel_filter = Filter { guild: None, ..filter };
        if let Ok(subscription) = subscribe(tag, event.name(), channel_filter) { subscriptions.push(subscription); }
    }
    ACTIVE.replace(Some(Active { tag, session: Session::new(scope, host::now()), _subscriptions: subscriptions }));
    host::defer(tag, 0);
    show(tag, 0);
}

async fn use_source(tag: u32, view: u32, entry: Entry, action: SourceAction) {
    let Some(scope) = scope_for(tag).filter(|&scope| timeline_current(tag, scope, entry)) else { return; };
    let Some(request) = SourceRequest::new(entry) else { return; };
    let started = VIEW.with_borrow_mut(|current| {
        let Some(active) = current.as_mut().filter(|active| active.tag == view && active.session == tag
            && active.source.is_none() && active.entries.contains(&entry))
        else { return false; };
        active.source = Some(request);
        true
    });
    if !started { return; }
    let visible = source_visible(scope, entry).await;
    let request = VIEW.with_borrow_mut(|current| {
        current.as_mut().filter(|active| active.tag == view && active.session == tag)?.source.take()
    });
    if !request.is_some_and(|request| permits_source(tag, scope, &request)) { return; }
    if !visible {
        toast("Ce message n’est plus vérifiable dans le salon actif.");
        return;
    }
    match action {
        SourceAction::Copy => {
            copy(&scope.url(entry.message));
            toast("Lien de la mention copié.");
        }
        SourceAction::Open => {
            if open_url(&scope.discord_url(entry.message)).is_err() {
                toast("Impossible d’ouvrir cette mention dans Discord.");
            } else if VIEW.with_borrow(|current| current.as_ref().is_some_and(|active| active.tag == view && active.session == tag)) {
                VIEW.replace(None);
            }
        }
    }
}

fn invalidate_source(tag: u32, message: u64, author: Option<u64>) {
    VIEW.with_borrow_mut(|current| {
        if let Some(request) = current.as_mut().filter(|view| view.session == tag)
            .and_then(|view| view.source.as_mut())
        {
            request.invalidate(message, author);
        }
    });
    timeline::invalidate_source(tag, message, author);
}

async fn event(tag: u32, payload: &Payload) {
    let Some(scope) = scope_for(tag) else { return; };
    if payload.channel() != Some(scope.channel) || payload.guild().is_some_and(|guild| guild != scope.guild) { return; }
    let name = payload.event();
    if name == Event::MessageDeleteBulk.name() {
        let pending = [
            VIEW.with_borrow(|slot| {
                slot.as_ref().filter(|view| view.session == tag)?.source.as_ref().map(SourceRequest::message)
            }),
            timeline::pending_source_message(tag),
        ];
        if pending == [None, None] { return; }
        let Some(ids) = payload.json().get("ids").filter(|ids| ids.kind() == JsonKind::Array) else { return; };
        for value in ids.items().into_iter().take(100) {
            if let Some(message) = value.text().and_then(|text| id(&text)) && pending.contains(&Some(message)) {
                invalidate_source(tag, message, None);
            }
        }
        return;
    }
    let Some(message) = payload.id().filter(|&id| id != 0) else { return; };
    if name == Event::MessageDelete.name() {
        invalidate_source(tag, message, None);
        let existing = ACTIVE.with_borrow(|slot| slot.as_ref().and_then(|active| active.session.find(message)));
        let Some(existing) = existing.filter(|entry| entry.deleted_at.is_none()) else { return; };
        let at = host::now();
        let mut witness = read_mention(scope, message, Some(existing.author), None).await;
        if matches!(witness, Witness::Verified(_)) && scope_for(tag) == Some(scope) {
            host::sleep(125).await;
            if scope_for(tag) != Some(scope) { return; }
            witness = read_mention(scope, message, Some(existing.author), None).await;
        }
        if matches!(witness, Witness::Absent) && scope_for(tag) == Some(scope) {
            ACTIVE.with_borrow_mut(|slot| {
                if let Some(active) = slot.as_mut().filter(|active| active.session.find(message) == Some(existing)) {
                    active.session.deleted(message, at);
                }
            });
        }
        return;
    }
    let author = payload.author().filter(|&author| author != 0);
    let (kind, edited) = if name == Event::MessageUpdate.name() {
        invalidate_source(tag, message, author);
        let Some(edited) = payload.json().get("edited_timestamp").and_then(|value| value.text())
            .filter(|edited| valid_edit_timestamp(edited)) else { return; };
        (Kind::Edited, Some(edited))
    } else if name == Event::MessageCreate.name() {
        (Kind::New, None)
    } else { return; };
    if author == Some(scope.account) { return; }
    let Some(ticket) = ACTIVE.with_borrow_mut(|slot| slot.as_mut()?.session.reserve(message, kind)) else { return; };
    let received_at = host::now();
    let mut witness = read_mention(scope, message, author, edited.as_deref()).await;
    if matches!(witness, Witness::Absent | Witness::Unpublished) && scope_for(tag) == Some(scope) {
        host::sleep(125).await;
        if scope_for(tag) == Some(scope) { witness = read_mention(scope, message, author, edited.as_deref()).await; }
    }
    let active_here = scope_for(tag) == Some(scope);
    let verified = match witness { Witness::Verified(author) if active_here => Some(author), _ => None };
    ACTIVE.with_borrow_mut(|slot| {
        if let Some(active) = slot.as_mut().filter(|active| active.tag == tag) {
            active.session.finish(message, kind, ticket, verified, received_at);
        }
    });
}

struct MidnightcordEventLogs;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    description: "Journaux temporaires des mentions, des arrivées et départs, des relations Discord et des exclusions de ton compte.",
    version: "0.1.0",
    author: "Midnightcord",
    enabled: false,
)]
impl Plugin for MidnightcordEventLogs {
    async fn init() -> Result<(), String> {
        let mut settings = vec![
            Spec {
                key: ENABLED.to_owned(), title: "Activer le journal des mentions".to_owned(),
                description: None, kind: SettingKind::Switch(SwitchSpec { default: false, holds: None }),
            },
            Spec { key: OPEN.to_owned(), title: "Ouvrir le journal des mentions".to_owned(), description: None, kind: SettingKind::Button(None) },
            Spec { key: STOP.to_owned(), title: "Arrêter le journal des mentions".to_owned(), description: None, kind: SettingKind::Button(None) },
        ];
        settings.extend(relationships::settings());
        settings.extend(timeouts::settings());
        settings.extend(members::settings());
        settings.push(timeline::setting());
        define(&settings);
        ENABLE.set(matches!(get(ENABLED), Value::Switch(true)));
        let action = add_message_action(MESSAGE_MENU, &MessageAction {
            row: Choice { label: TITLE.to_owned(), icon: None, danger: false },
            priority: 0, conditional: true, children: Vec::new(),
        });
        ACTION.set(action.ok());
        Ok(())
    }

    async fn setting_changed(key: String, _value: Value) {
        if key == relationships::ENABLED { relationships::stop(); }
        if key == timeouts::ENABLED { timeouts::stop(); }
        if key == members::ENABLED { members::stop(); }
        if key == ENABLED {
            ENABLE.set(matches!(get(ENABLED), Value::Switch(true)));
            if !ENABLE.get() { stop(); }
        }
    }

    async fn setting_pressed(key: String) {
        match key.as_str() {
            OPEN => start().await,
            STOP => stop(),
            relationships::OPEN => relationships::open().await,
            timeouts::OPEN => timeouts::open().await,
            members::OPEN => members::open().await,
            timeline::OPEN => timeline::open().await,
            _ => {}
        }
    }

    async fn account_switched(user: u64) {
        stop();
        relationships::account_switched(user);
        timeouts::account_switched(user);
        members::account_switched(user);
        timeline::account_switched(user);
    }

    async fn deferred(tag: u32, id: u64) {
        if tag == relationships::WATCH { return relationships::watch(id).await; }
        if tag == timeline::WATCH { return timeline::watch(id).await; }
        if members::owns(tag) { return members::deferred(tag, id).await; }
        if timeouts::owns(tag) {
            if let Ok(ticket) = u32::try_from(id) {
                match tag {
                    timeouts::WATCH => timeouts::watch(ticket).await,
                    timeouts::DRAIN => timeouts::drain(ticket).await,
                    _ => {}
                }
            }
            return;
        }
        if scope_for(tag).is_some() { host::sleep(1_000).await; }
        if scope_for(tag).is_some() {
            host::defer(tag, 0);
        } else if ACTIVE.with_borrow(|slot| slot.as_ref().is_some_and(|active| active.tag == tag)) {
            stop();
        }
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if tag == relationships::SIGNAL { return relationships::observe(payload).await; }
        if members::owns(tag) { return members::observe(tag, payload); }
        if timeouts::owns(tag) { return timeouts::observe(tag, payload); }
        event(tag, payload).await;
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        tag == MESSAGE_MENU && log_tag().and_then(scope_for).is_some_and(|scope| {
            message.id().is_some_and(|id| id != 0) && message.channel() == Some(scope.channel)
                && message.guild().is_none_or(|guild| guild == scope.guild)
                && !message.flags().intersects(
                    MessageFlags::EPHEMERAL | MessageFlags::LOADING | MessageFlags::SOURCE_MESSAGE_DELETED
                )
        })
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if child.is_none() && Self::action_visible(tag, message) {
            if let Some(tag) = log_tag() { show(tag, 0); }
        }
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        if timeline::owns(tag) { return timeline::ui_event(tag, event).await; }
        if members::owns(tag) { return members::ui_event(tag, event).await; }
        if timeouts::owns(tag) { return timeouts::ui_event(tag, event).await; }
        if tag >= 0x8000_0000 { return relationships::ui_event(tag, event); }
        let view = VIEW.with_borrow(|slot| {
            let view = slot.as_ref()?;
            let offset = tag.checked_sub(view.tag).filter(|offset| *offset < VIEW_TAGS)?;
            let source = SourceAction::from_offset(offset).and_then(|(action, index)| {
                view.entries.get(index).copied().map(|entry| (action, entry))
            });
            Some((view.session, view.tag, view.page, offset, source))
        });
        let Some((session, view, page, action, source)) = view else { return; };
        if scope_for(session).is_none() {
            VIEW.replace(None);
            return;
        }
        if action == 0 && matches!(event, UiEvent::Dismissed) { VIEW.replace(None); }
        if !matches!(event, UiEvent::Press) { return; }
        match action {
            PREVIOUS => show(session, page.saturating_sub(1)),
            NEXT => show(session, page.saturating_add(1)),
            REFRESH => show(session, page),
            CLEAR => {
                ACTIVE.with_borrow_mut(|slot| {
                    if let Some(active) = slot.as_mut() { active.session.clear(); }
                });
                show(session, 0);
            }
            CLOSE => stop(),
            _ => {
                if let Some((source_action, entry)) = source { use_source(session, view, entry, source_action).await; }
            }
        }
    }
}
