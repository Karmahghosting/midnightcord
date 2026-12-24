/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use super::message_menu_scope::Selection;
use super::session::{self, Row, Session, Target};
use exports::sunbird::plugin::rewrite_handler::Verdict;
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::{Body, Message, MessageFlags},
    gateway::{Filter, Payload, Subscription},
    host::{current_user, foreground_user},
    json::{Kind, Value},
    rewrite::intercept,
    settings::{Kind as SettingKind, Spec, define},
    stores::{Cell, sql},
    ui::{Action, Choice, MessageAction, add_message_action, current_place, toast},
};
use sunbird_sdk::{Api, Event};

const HIDE: u32 = 1;
const SHOW: u32 = 2;
const EVENT: u32 = 3;
const HISTORY: u32 = 4;
const SEARCH: u32 = 5;
const HIDE_PEER: u32 = 6;
const SHOW_PEER: u32 = 7;
const RESET: &str = "clearHiddenMessages";

struct Hooks {
    _actions: [Action; 4],
    _events: [Subscription; 2],
    _responses: [Interceptor; 4],
}

thread_local! {
    static HOOKS: RefCell<Option<Hooks>> = const { RefCell::new(None) };
    static SESSION: RefCell<Session> = RefCell::new(Session::default());
}

impl Row for Value {
    fn set_json(&mut self, key: &str, value: &str) -> bool { self.set(key, value) }
    fn remove_field(&mut self, key: &str) { self.remove(key); }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Place {
    owner: u64,
    channel: u64,
    guild: Option<u64>,
}

fn place() -> Option<Place> {
    let owner = session::account(current_user(), foreground_user());
    SESSION.with_borrow_mut(|state| state.observe(owner));
    let owner = owner?;
    let place = current_place();
    Some(Place { owner, channel: place.channel?, guild: place.guild })
}

fn target(message: &Message, place: Place) -> Option<Target> {
    let scope = Selection::new(
        Some(place.owner), Some(place.channel), place.guild,
        message.channel(), message.guild(), message.id(),
    )?;
    if message.flags().intersects(
        MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
            | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HIDDEN_SUSPENDED_USER
    ) {
        return None;
    }
    let json = message.json();
    if json.get("type").is_some_and(|t| t.kind() != Kind::Number || !matches!(t.unsigned(), Some(0 | 19)))
        || ["redacted", "deleted"].iter().any(|key| json.get(key).is_some_and(|value| {
            value.kind() != Kind::Null && value.boolean() != Some(false)
        }))
        || json.get("deleted_at").is_some_and(|v| v.kind() != Kind::Null)
    {
        return None;
    }
    Target::new(scope, message.author()?.id())
}

fn selected(message: &Message) -> Option<Target> {
    let here = place()?;
    let item = target(message, here)?;
    (place() == Some(here)).then_some(item)
}

fn conceal(message: &Message, here: Place) -> bool {
    let Some(item) = target(message, here) else { return false };
    if !SESSION.with_borrow(|state| state.contains(item)) || place() != Some(here) {
        return false;
    }
    let flags = message.flags();
    let media = MessageFlags::IS_COMPONENTS_V2 | MessageFlags::IS_VOICE_MESSAGE | MessageFlags::HAS_SNAPSHOT;
    if flags.intersects(media) && message.set_flags(flags & !media).is_err() {
        return false;
    }
    session::conceal(&mut message.json());
    true
}

fn apply(message: &Message, here: Place) {
    if message.channel() != Some(here.channel) || conceal(message, here) {
        return;
    }
    // A reply may include the hidden message. Only mask that embedded row.
    if let Some(id) = message.reply_to()
        && let Some(reference) = message.referenced()
        && reference.id() == Some(id)
    {
        conceal(&reference, here);
    }
}

fn action(tag: u32, title: &str) -> Result<Action, String> {
    add_message_action(tag, &MessageAction {
        row: Choice { label: title.to_owned(), icon: None, danger: false },
        priority: 0,
        conditional: true,
        children: Vec::new(),
    }).map_err(|error| error.name().to_owned())
}

fn response(tag: u32, api: Api) -> Interceptor {
    intercept_responses(tag, &Route { method: Some(Method::Get), endpoint: api.into() })
}

struct MidnightcordHideMessages;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [rewrite, discord_write, gateway],
    enabled: false,
    description: "Masque temporairement un message reçu à son prochain chargement, depuis le menu du message.",
    author: "Midnightcord, port de HideMessages par yash",
    version: "0.1.0",
)]
impl Plugin for MidnightcordHideMessages {
    async fn init() -> Result<(), String> {
        let all = Filter { channel: None, guild: None, author: None };
        HOOKS.set(Some(Hooks {
            _actions: [
                action(HIDE, "Masquer pour cette session au prochain chargement")?,
                action(SHOW, "Réafficher le message au prochain chargement")?,
                action(HIDE_PEER, "Masquer les messages de cette personne dans ce MP")?,
                action(SHOW_PEER, "Réafficher les messages de cette personne dans ce MP")?,
            ],
            _events: [
                intercept(EVENT, Event::MessageCreate.name(), all).map_err(|e| e.name().to_owned())?,
                intercept(EVENT, Event::MessageUpdate.name(), all).map_err(|e| e.name().to_owned())?,
            ],
            _responses: [
                response(HISTORY, Api::Messages), response(HISTORY, Api::Message),
                response(HISTORY, Api::Pins), response(SEARCH, Api::Search),
            ],
        }));
        define(&[Spec {
            key: RESET.to_owned(),
            title: "Réafficher tous les messages de cette session".to_owned(),
            description: Some("Les messages réapparaissent au prochain chargement par Discord.".to_owned()),
            kind: SettingKind::Button(None),
        }]);
        Ok(())
    }

    async fn account_switched(_user: u64) {
        SESSION.with_borrow_mut(|state| state.observe(None));
    }

    async fn setting_pressed(key: String) {
        if key == RESET {
            SESSION.with_borrow_mut(Session::clear);
            toast("La liste est vide. Les messages réapparaîtront au prochain chargement.");
        }
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        if !matches!(tag, HIDE | SHOW | HIDE_PEER | SHOW_PEER) { return false; }
        let Some(item) = selected(message) else { return false };
        SESSION.with_borrow_mut(|state| match tag {
            HIDE_PEER | SHOW_PEER => state.offer_peer(item, tag == HIDE_PEER),
            _ => state.offer(item, tag == HIDE),
        })
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if child.is_some() || !matches!(tag, HIDE | SHOW | HIDE_PEER | SHOW_PEER) { return; }
        let Some(item) = selected(message) else { return };
        if matches!(tag, HIDE_PEER | SHOW_PEER) {
            let hide = tag == HIDE_PEER;
            let Some(serial) = SESSION.with_borrow(|state| state.peer_ticket(item, hide)) else { return };
            // A missing guild id alone is not proof of a private channel.
            let params = vec![item.scope.account.to_string(), item.scope.channel.to_string(), item.author.to_string()];
            let verified = sql(include_str!("../../home-typing/src/private-channel.sql").to_owned(), params).await
                .is_ok_and(|rows| matches!(rows.rows.as_slice(), [row] if matches!(row.as_slice(), [Cell::Integer(1)])));
            if selected(message) != Some(item) { return; }
            match SESSION.with_borrow_mut(|state| state.confirm_peer(item, hide, serial, verified)) {
                Ok(true) if hide => toast("Les messages de cette personne seront masqués ici au prochain chargement."),
                Ok(true) => toast("Les messages seront réaffichés au prochain chargement, sauf ceux masqués individuellement."),
                Ok(false) if !verified => toast("Impossible de vérifier cette conversation privée."),
                Ok(false) => {}
                Err(()) => toast("Limite de 64 personnes masquées en MP pour cette session."),
            }
            return;
        }
        match SESSION.with_borrow_mut(|state| state.confirm(item, tag == HIDE)) {
            Ok(true) if tag == HIDE => toast("Ce message sera masqué au prochain chargement, pour cette session."),
            Ok(true) => toast("Ce message sera réaffiché au prochain chargement."),
            Ok(false) => {}
            Err(()) => toast("Limite de 1 024 messages masqués atteinte pour cette session."),
        }
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if tag == EVENT && let Some(here) = place() && payload.channel() == Some(here.channel)
            && SESSION.with_borrow(|state| state.active_in(here.owner, here.channel))
            && let Some(message) = payload.message()
        {
            apply(&message, here);
        }
        Verdict::Keep
    }

    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if !matches!(tag, HISTORY | SEARCH) || request.method != Method::Get || status != 200 {
            return None;
        }
        let here = place()?;
        let guild_search = tag == SEARCH && request.channel.is_none()
            && here.guild.is_some() && request.guild == here.guild;
        if (!guild_search && request.channel != Some(here.channel))
            || !SESSION.with_borrow(|state| state.active_in(here.owner, here.channel))
        {
            return None;
        }
        for message in body.messages().into_iter().take(500) {
            apply(&message, here);
        }
        None
    }
}
