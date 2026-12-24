/* Midnightcord port of Signature by Vendicated and contributors. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::draft::{DraftScope, Session, append, signature};
use exports::sunbird::plugin::messages_handler::Verdict;
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    host::current_user,
    messages::{SendHook, hook_send},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    types::{Icon, Place},
    ui::{
        Align, Button, ButtonStyle, Component, Mounted, Node, Space, Stack, Text, TextStyle,
        UiError, copy, current_place, insert_composer, mount, open_page, toast,
    },
};
use sunbird_sdk::Slot;

const SHOW_ICON: &str = "signatureShowIcon";
const START_ACTIVE: &str = "signatureActive";
const AUTOMATIC: &str = "signatureAutomatic";
const SEND: u32 = 5;
const BODY: &str = "signatureName";
const HEADER: &str = "signatureHeader";
const PREVIEW: &str = "signaturePreview";
const TITLE: &str = "Signature";

const INSERT: u32 = 1;
const COPY: u32 = 2;
const PAUSE: u32 = 3;
const CLOSE: u32 = 4;

struct ComposerButton {
    tag: u32,
    owner: u64,
    node: Node,
    _mount: Mounted,
}

struct Preview {
    tag: u32,
    scope: DraftScope,
    text: Option<String>,
    _mount: Mounted,
}

thread_local! {
    static HOOK: RefCell<Option<SendHook>> = const { RefCell::new(None) };
    static NEXT_TAG: Cell<u32> = const { Cell::new(8) };
    static SESSION: RefCell<Session> = RefCell::default();
    static BUTTON: RefCell<Option<ComposerButton>> = const { RefCell::new(None) };
    static PAGE: RefCell<Option<Preview>> = const { RefCell::new(None) };
}

fn next_tag() -> Option<u32> {
    let tag = NEXT_TAG.get();
    NEXT_TAG.set(tag.checked_add(8)?);
    Some(tag)
}

fn scope_for(account: u64, place: Place) -> Option<DraftScope> {
    DraftScope::new(account, place.channel, place.guild)
}

fn foreground() -> Option<DraftScope> {
    let account = current_user()?;
    let scope = scope_for(account, current_place())?;
    (current_user() == Some(account)).then_some(scope)
}

fn enabled(key: &str) -> bool { !matches!(get(key), Value::Switch(false)) }

fn paused(account: u64) -> bool {
    SESSION.with_borrow(|session| session.paused(account, enabled(START_ACTIVE)))
}

fn formatted() -> Option<String> {
    let body = match get(BODY) { Value::Text(value) => value, _ => return None };
    let header = match get(HEADER) { Value::Text(value) => value, _ => ">".to_owned() };
    signature(&header, &body)
}

fn button(label: &str, icon: Option<Icon>, style: ButtonStyle, active: bool) -> Component {
    Component::Button(Button { label: label.to_owned(), icon, style, active, disabled: false })
}

fn composer_button(owner: u64) -> Component {
    let active = formatted().is_some() && !paused(owner);
    button(TITLE, Some(Icon::Mana("Pencil".to_owned())), ButtonStyle::Icon, active)
}

fn refresh_composer() {
    if !enabled(SHOW_ICON) {
        BUTTON.take();
        return;
    }
    let Some(scope) = foreground() else { return; };
    let updated = BUTTON.with_borrow(|slot| slot.as_ref().is_some_and(|mounted| {
        mounted.owner == scope.account && mounted.node.update(&composer_button(mounted.owner)).is_ok()
    }));
    if updated { return; }
    BUTTON.take();
    let Some(tag) = next_tag() else { return; };
    let Ok(node) = Node::create(tag, &composer_button(scope.account)) else { return; };
    let Ok(mounted) = mount(Slot::ComposerActions.name(), &node) else { return; };
    if current_user() == Some(scope.account) {
        BUTTON.set(Some(ComposerButton { tag, owner: scope.account, node, _mount: mounted }));
    }
}

fn line(message: &str, style: TextStyle) -> Result<Node, UiError> {
    Node::create(0, &Component::Text(Text { value: message.to_owned(), style, color: None }))
}

fn control(root: &Node, tag: u32, label: &str, style: ButtonStyle) -> Result<(), UiError> {
    root.insert(&Node::create(tag, &button(label, None, style, false))?, None);
    Ok(())
}

fn preview(scope: DraftScope, tag: u32, formatted: Option<String>) -> Result<Preview, UiError> {
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    if let Some(text) = &formatted {
        root.insert(&line(text, TextStyle::Body)?, None);
        control(&root, tag + COPY, "Copier la signature", ButtonStyle::Secondary)?;
        if paused(scope.account) {
            control(&root, tag + PAUSE, "Reprendre la signature", ButtonStyle::Secondary)?;
        } else {
            if scope.can_insert() {
                control(&root, tag + INSERT, "Insérer au curseur", ButtonStyle::Primary)?;
            }
            control(&root, tag + PAUSE, "Mettre la signature en pause", ButtonStyle::Secondary)?;
        }
    } else {
        root.insert(&line("Renseigne ton texte de signature et vérifie son préfixe dans les réglages.", TextStyle::Muted)?, None);
    }
    control(&root, tag + CLOSE, "Fermer", ButtonStyle::Secondary)?;
    let mounted = open_page(TITLE, &root)?;
    Ok(Preview { tag, scope, text: formatted, _mount: mounted })
}

fn show(scope: DraftScope) {
    if foreground() != Some(scope) { return; }
    PAGE.take();
    let Some(tag) = next_tag() else { return; };
    match preview(scope, tag, formatted()) {
        Ok(page) if foreground() == Some(scope) => PAGE.set(Some(page)),
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher la signature."),
    }
}

fn sync_hook() {
    HOOK.with_borrow_mut(|hook| {
        if matches!(get(AUTOMATIC), Value::Switch(true)) {
            hook.get_or_insert_with(|| hook_send(SEND));
        } else {
            hook.take();
        }
    });
}

struct MidnightcordSignature;

#[sunbird_sdk::plugin(
    grants: [messages],
    platform: "desktop",
    description: "Insère ta signature dans le composeur ou automatiquement à l’envoi, sur demande.",
    version: "0.2.0",
    author: "Midnightcord, port de Signature par Vendicated et contributeurs",
    enabled: false,
    min_sunbird: "2026.12.11.0121",
)]
impl Plugin for MidnightcordSignature {
    async fn init() -> Result<(), String> {
        let switch = |key: &str, title: &str| Spec {
            key: key.to_owned(), title: title.to_owned(), description: None,
            kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
        };
        define(&[
            Spec {
                key: BODY.to_owned(), title: "Texte de la signature".to_owned(),
                description: None, kind: Kind::Multiline(String::new()),
            },
            Spec {
                key: HEADER.to_owned(), title: "Préfixe de la signature".to_owned(),
                description: None, kind: Kind::Text(">".to_owned()),
            },
            switch(SHOW_ICON, "Afficher le bouton dans le composeur"),
            switch(START_ACTIVE, "Activer la signature au démarrage"),
            Spec {
                key: AUTOMATIC.to_owned(), title: "Signer automatiquement à l’envoi (tous les comptes)".to_owned(),
                description: Some("Même signature sur tous les comptes. Désactive la signature automatique du module JavaScript avant d’utiliser cette option.".to_owned()),
                kind: Kind::Switch(SwitchSpec { default: false, holds: None }),
            },
            Spec {
                key: PREVIEW.to_owned(), title: "Prévisualiser la signature".to_owned(),
                description: None, kind: Kind::Button(None),
            },
        ]);
        sync_hook();
        refresh_composer();
        Ok(())
    }

    fn send(tag: u32, text: String, place: Place) -> Verdict {
        if tag != SEND || !matches!(get(AUTOMATIC), Value::Switch(true)) { return Verdict::Keep; }
        let Some(scope) = foreground() else { return Verdict::Keep };
        if !scope.can_insert() || paused(scope.account) || !scope.accepts(scope_for(scope.account, place), foreground()) {
            return Verdict::Keep;
        }
        formatted().and_then(|body| append(&text, &body)).map_or(Verdict::Keep, Verdict::Replace)
    }

    async fn setting_changed(key: String, _value: Value) {
        if key == AUTOMATIC { sync_hook(); }
        PAGE.take();
        if key == START_ACTIVE { SESSION.with_borrow_mut(Session::clear); }
        refresh_composer();
    }

    async fn setting_pressed(key: String) {
        if key == PREVIEW {
            if let Some(scope) = foreground() { show(scope); }
            else { toast("Compte Discord actif indisponible."); }
        }
    }

    async fn account_switched(_user: u64) {
        PAGE.take();
        BUTTON.take();
        SESSION.with_borrow_mut(Session::clear);
        refresh_composer();
    }

    async fn ui_event(tag: u32, event: Event, place: Place) {
        let composer_owner = BUTTON.with_borrow(|slot| slot.as_ref().filter(|button| button.tag == tag).map(|button| button.owner));
        if let Some(owner) = composer_owner && matches!(event, Event::Press) {
            if let Some(scope) = scope_for(owner, place).filter(|scope| scope.can_insert()) && enabled(SHOW_ICON) {
                show(scope);
            }
            return;
        }
        let Some((base, scope)) = PAGE.with_borrow(|slot| slot.as_ref().map(|page| (page.tag, page.scope))) else { return; };
        let Some(delta) = tag.checked_sub(base).filter(|&delta| delta <= CLOSE) else { return; };
        if delta == 0 && matches!(event, Event::Dismissed) {
            PAGE.take();
            return;
        }
        if !matches!(event, Event::Press) || !scope.accepts(scope_for(scope.account, place), foreground()) { return; }
        if delta == CLOSE {
            PAGE.take();
            return;
        }
        let text = formatted();
        let matches = PAGE.with_borrow(|slot| slot.as_ref().is_some_and(|page| page.text == text));
        let Some(text) = text.filter(|_| matches) else {
            return show(scope);
        };
        match delta {
            COPY => {
                copy(&text);
                toast("Signature copiée.");
            }
            PAUSE => {
                let resting = !paused(scope.account);
                SESSION.with_borrow_mut(|session| session.set(scope.account, resting));
                refresh_composer();
                show(scope);
            }
            INSERT if scope.can_insert() && !paused(scope.account) => {
                PAGE.take();
                if scope.accepts(scope_for(scope.account, place), foreground())
                    && !paused(scope.account)
                    && formatted().as_ref() == Some(&text)
                    && insert_composer(&format!("\n{text}")).is_err()
                {
                    toast("Impossible d’insérer la signature dans le brouillon.");
                }
            }
            _ => {}
        }
    }
}
