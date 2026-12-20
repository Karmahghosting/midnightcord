/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;

use super::media::{self, Hidden, MIN_ID, Target};
use super::message_menu_scope::Selection;
use exports::sunbird::plugin::rewrite_handler::Verdict;
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::{Body, Message},
    gateway::{Filter, Payload, Subscription},
    host::{current_user, foreground_user},
    json::{Kind, Value},
    rewrite::intercept,
    settings::{Kind as SettingKind, Spec, define},
    storage,
    ui::{
        Action, Choice, Decorator, MessageAction, Piece, Rendered, add_message_action,
        choose, current_place, decorate, toast,
    },
};
use sunbird_sdk::{Api, Decoration, Event};

const HIDE: u32 = 1;
const SHOW: u32 = 2;
const LABEL: u32 = 3;
const MESSAGE: u32 = 4;
const HISTORY: u32 = 5;
const RESET: &str = "resetHiddenMedia";
const FAILED: &str = "Impossible d’enregistrer ce choix sur le compte actif.";

struct Hooks {
    _actions: [Action; 2],
    _events: [Subscription; 2],
    _history: Interceptor,
    label: Decorator,
}

struct Session {
    hidden: Hidden,
    filtered: BTreeSet<(u64, u64)>,
}

thread_local! {
    static HOOKS: RefCell<Option<Hooks>> = const { RefCell::new(None) };
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    static OFFER: Cell<Option<(Selection, u32)>> = const { Cell::new(None) };
    static REVISION: Cell<u64> = const { Cell::new(0) };
}

fn key(owner: u64) -> String {
    format!("HideMedia_HiddenIds.v1.{owner}")
}

fn invalidate(message: Option<u64>) {
    HOOKS.with_borrow(|slot| {
        if let Some(hooks) = slot {
            hooks.label.invalidate(message);
        }
    });
}

fn forget() {
    OFFER.set(None);
    SESSION.take();
    REVISION.set(REVISION.get().wrapping_add(1));
}

fn account() -> Option<u64> {
    media::account(current_user(), foreground_user())
}

fn selected() -> Option<u64> {
    let owner = account();
    if SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|s| Some(s.hidden.owner) != owner)) {
        forget();
    }
    let owner = owner?;
    if SESSION.with_borrow(Option::is_none) {
        let hidden = Hidden::read(owner, storage::get(&key(owner)).as_deref())?;
        if account() != Some(owner) { return None; }
        SESSION.set(Some(Session { hidden, filtered: BTreeSet::new() }));
    }
    Some(owner)
}

fn hidden(target: Target) -> bool {
    SESSION.with_borrow(|slot| slot.as_ref().is_some_and(|session| session.hidden.contains(target)))
}

fn save(next: Hidden) -> bool {
    let owner = next.owner;
    if account() != Some(owner) || storage::set(&key(owner), &next.encode()).is_err() {
        return false;
    }
    if account() != Some(owner) {
        forget();
        return false;
    }
    REVISION.set(REVISION.get().wrapping_add(1));
    SESSION.with_borrow_mut(|slot| {
        let Some(session) = slot else { return false };
        if session.hidden.owner != owner { return false; }
        session.filtered.retain(|&(channel, message)| next.contains(Target { owner, channel, message }));
        session.hidden = next;
        true
    })
}

fn target(selection: Selection) -> Target {
    Target { owner: selection.account, channel: selection.channel, message: selection.message }
}

fn offer(tag: u32, message: &Message) -> Option<Selection> {
    let place = current_place();
    let scope = Selection::new(
        selected(), place.channel, place.guild, message.channel(), message.guild(), message.id(),
    )?;
    let item = target(scope);
    if item.channel < MIN_ID || item.message < MIN_ID { return None; }
    match tag {
        SHOW if hidden(item) => Some(scope),
        HIDE if !hidden(item) && !media::replacements(&message.json().to_text(), item)?.is_empty() => Some(scope),
        _ => None,
    }
}

fn choice(label: &str) -> Choice {
    Choice { label: label.to_owned(), icon: None, danger: false }
}

fn action(tag: u32, label: &str) -> Result<Action, String> {
    add_message_action(tag, &MessageAction {
        row: choice(label), priority: 0, conditional: true, children: Vec::new(),
    }).map_err(|error| error.name().to_owned())
}

// The SDK broadcasts synthetic updates to every signed-in store. Only filter
// the client's existing incoming views, never enqueue messages or replay URLs.
fn filter(value: &Value, owner: u64, channel: u64) {
    let Some(message) = value.get("id").and_then(|id| id.unsigned()) else { return };
    let item = Target { owner, channel, message };
    if !hidden(item) { return; }
    let Some(changes) = media::replacements(&value.to_text(), item) else { return };
    if changes.is_empty() || account() != Some(owner) || current_place().channel != Some(channel) {
        return;
    }
    if changes.into_iter().all(|(key, json)| value.set(key, &json)) {
        SESSION.with_borrow_mut(|slot| {
            if let Some(session) = slot {
                session.filtered.insert((channel, message));
            }
        });
        invalidate(Some(message));
    }
}

struct MidnightcordHideMedia;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [rewrite, discord_write],
    enabled: false,
    description: "Masque ou réaffiche les médias d’un message reçu à son prochain chargement, depuis le menu du message.",
    author: "Midnightcord, port de HideMedia par Ven",
    version: "0.1.0",
)]
impl Plugin for MidnightcordHideMedia {
    async fn init() -> Result<(), String> {
        let all = Filter { channel: None, guild: None, author: None };
        HOOKS.set(Some(Hooks {
            _actions: [
                action(HIDE, "Masquer les médias au prochain chargement")?,
                action(SHOW, "Réafficher les médias au prochain chargement")?,
            ],
            _events: [
                intercept(MESSAGE, Event::MessageCreate.name(), all).map_err(|e| e.name().to_owned())?,
                intercept(MESSAGE, Event::MessageUpdate.name(), all).map_err(|e| e.name().to_owned())?,
            ],
            _history: intercept_responses(HISTORY, &Route {
                method: Some(Method::Get), endpoint: Api::Messages.into(),
            }),
            label: decorate(LABEL, Decoration::MessageContent.name(), 0).map_err(|e| e.name().to_owned())?,
        }));
        define(&[Spec {
            key: RESET.to_owned(),
            title: "Réafficher tous les médias de ce compte".to_owned(),
            description: Some("Efface les choix locaux. Les médias reviennent au prochain chargement des messages.".to_owned()),
            kind: SettingKind::Button(None),
        }]);
        Ok(())
    }

    async fn account_switched(_user: u64) {
        forget();
        invalidate(None);
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        let Some(scope) = offer(tag, message) else { return false };
        OFFER.set(Some((scope, tag)));
        true
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        let Some((scope, expected)) = OFFER.take() else { return };
        if child.is_some() || tag != expected || offer(tag, message) != Some(scope) { return; }
        let Some(mut next) = SESSION.with_borrow(|slot| slot.as_ref().map(|s| s.hidden.clone())) else { return };
        if !next.change(target(scope), tag == HIDE) {
            return toast("Limite de 1 024 messages atteinte. Réaffiche un média pour libérer une place.");
        }
        if !save(next) { return toast(FAILED); }
        invalidate(Some(scope.message));
        toast(if tag == HIDE {
            "Les médias seront masqués au prochain chargement de ce message."
        } else {
            "Les médias reviendront au prochain chargement de ce message."
        });
    }

    async fn setting_pressed(key: String) {
        if key != RESET { return; }
        let Some(owner) = selected() else { return toast(FAILED) };
        if SESSION.with_borrow(|slot| slot.as_ref().is_none_or(|s| s.hidden.is_empty())) {
            return toast("Aucun média masqué pour ce compte.");
        }
        let revision = REVISION.get();
        let choice = choose(
            Some("Réafficher tous les médias ?".to_owned()),
            Some("Les choix de masquage de ce compte seront effacés.".to_owned()),
            vec![choice("Réafficher"), choice("Annuler")],
        ).await;
        if choice != Some(0) || revision != REVISION.get() || selected() != Some(owner) { return; }
        let Some(empty) = Hidden::read(owner, None) else { return };
        if !save(empty) { return toast(FAILED); }
        OFFER.set(None);
        invalidate(None);
        toast("Les médias reviendront au prochain chargement des messages.");
    }

    fn render(tag: u32, message: u64) -> Option<Rendered> {
        if tag != LABEL || message < MIN_ID { return None; }
        let owner = selected()?;
        let channel = current_place().channel?;
        if !hidden(Target { owner, channel, message }) { return None; }
        let applied = SESSION.with_borrow(|slot| {
            slot.as_ref().is_some_and(|session| session.filtered.contains(&(channel, message)))
        });
        let text = if applied { "Médias masqués" } else { "Masquage au prochain chargement" };
        Some(Rendered {
            pieces: vec![Piece { text: text.to_owned(), color: None, icons: Vec::new() }],
            tint: None,
        })
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if tag == MESSAGE && let Some(owner) = selected()
            && let Some(channel) = payload.channel()
        {
            filter(&payload.json(), owner, channel);
        }
        Verdict::Keep
    }

    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if tag != HISTORY || request.method != Method::Get || status != 200 { return None; }
        let owner = selected()?;
        let channel = request.channel?;
        if current_place().channel != Some(channel) { return None; }
        let list = body.json()?;
        if list.kind() == Kind::Array {
            for message in list.items().into_iter().take(100) {
                filter(&message, owner, channel);
            }
        }
        None
    }
}
