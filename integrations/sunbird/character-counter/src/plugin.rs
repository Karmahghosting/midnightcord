/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::counter::{Draft, Target};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    host::{current_user, foreground_user},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    stores::{self, sql},
    types::{Icon, Place},
    ui::{
        Align, Button, ButtonStyle, Component, Dialog, DialogSize, Input, InputStyle, Mounted,
        Node, Space, Stack, Text, TextStyle, UiError, current_place, insert_composer, mount, open_dialog, toast,
    },
};
use sunbird_sdk::Slot;

const COMPOSER: u32 = 1;
const INPUT: u32 = 1;
const COUNT: u32 = 2;
const INSERT: u32 = 3;
const STRIDE: u32 = 4;
const OPEN: &str = "openCharacterCounter";
const COLORS: &str = "colorEffects";
const ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M4 3h16v5h-2V5h-5v10h2v2H9v-2h2V5H6v3H4V3zm-1 16h18v2H3v-2z"/></svg>"#;
const PREMIUM: &str = "
    WITH profile AS (
        SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
            THEN CAST(v AS TEXT) END AS doc FROM meta WHERE k = 'me'
    )
    SELECT JSON_EXTRACT(doc, '$.premium_type') FROM profile
    WHERE JSON_EXTRACT(doc, '$.id') = ?1 AND JSON_TYPE(doc, '$.premium_type') = 'integer'
    LIMIT 2";

thread_local! {
    static BUTTON: RefCell<Option<Mounted>> = const { RefCell::new(None) };
    static EDITOR: RefCell<Option<Editor>> = const { RefCell::new(None) };
    static GENERATION: Cell<u32> = const { Cell::new(0) };
}

fn next_tag() -> u32 {
    let next = GENERATION.get().wrapping_add(STRIDE).max(STRIDE);
    GENERATION.set(next);
    next
}

fn target(place: Place) -> Option<Target> {
    Target::checked(foreground_user(), current_user(), place.channel, place.guild)
}

async fn premium(account: u64) -> Option<i64> {
    let result = sql(PREMIUM.to_owned(), vec![account.to_string()]).await.ok()?;
    let [row] = result.rows.as_slice() else { return None };
    let [stores::Cell::Integer(value)] = row.as_slice() else { return None };
    Some(*value)
}

fn count(draft: &Draft, colors: bool) -> Component {
    Component::Text(Text { value: draft.label(), style: TextStyle::Heading, color: draft.color(colors) })
}

fn insert_button(draft: &Draft) -> Component {
    Component::Button(Button {
        label: "Insérer dans le brouillon".to_owned(), icon: None,
        style: ButtonStyle::Primary, active: false, disabled: !draft.ready(),
    })
}

struct Editor {
    _dialog: Mounted,
    tag: u32,
    target: Target,
    draft: Draft,
    colors: bool,
    label: Node,
    confirm: Node,
}

impl Editor {
    fn show(tag: u32, target: Target, premium: Option<i64>) -> Result<Self, UiError> {
        let draft = Draft::new(target, premium);
        let colors = !matches!(get(COLORS), Value::Switch(false));
        let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
        root.insert(&Node::create(tag + INPUT, &Component::Input(Input {
            initial: String::new(), placeholder: "Écris ou colle ton texte ici…".to_owned(),
            style: InputStyle::Plain, multiline: true,
        }))?, None);
        let label = Node::create(tag + COUNT, &count(&draft, colors))?;
        root.insert(&label, None);
        // Keep the action out of the default footer. Enter edits the text and never inserts it.
        let confirm = Node::create(tag + INSERT, &insert_button(&draft))?;
        root.insert(&confirm, None);
        let dialog = open_dialog(&Dialog {
            title: "Compteur de caractères".to_owned(),
            subtitle: Some("Seul le texte de cette fenêtre est compté. L’insertion se fait au curseur du brouillon.".to_owned()),
            size: DialogSize::Medium,
        }, &root, None)?;
        Ok(Self { _dialog: dialog, tag, target, draft, colors, label, confirm })
    }

    fn edit(&mut self, text: String) {
        let ready = self.draft.ready();
        self.draft.edit(text);
        let _ = self.label.update(&count(&self.draft, self.colors));
        if ready != self.draft.ready() {
            let _ = self.confirm.update(&insert_button(&self.draft));
        }
    }
}

async fn open(place: Place) {
    let Some(scope) = target(place).filter(|scope| target(current_place()) == Some(*scope)) else {
        toast("Ouvre un salon pour utiliser le compteur.");
        return;
    };
    if EDITOR.with_borrow(|slot| slot.as_ref().is_some_and(|editor| editor.target == scope)) { return; }
    EDITOR.replace(None);
    let tag = next_tag();
    let tier = premium(scope.account).await;
    if tag != GENERATION.get() || target(current_place()) != Some(scope) { return; }
    match Editor::show(tag, scope, tier) {
        Ok(editor) => EDITOR.set(Some(editor)),
        Err(_) => toast("Impossible d’ouvrir le compteur de caractères."),
    }
}

struct MidnightcordCharacterCounter;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Compte les caractères dans une fenêtre de rédaction et insère le texte dans le brouillon sur demande.",
    author: "Midnightcord, port de CharacterCounter par thororen et creations",
    version: "0.1.0",
)]
impl Plugin for MidnightcordCharacterCounter {
    async fn init() -> Result<(), String> {
        define(&[
            Spec {
                key: OPEN.to_owned(), title: "Ouvrir le compteur de caractères".to_owned(),
                description: Some("La limite passe de 2 000 à 4 000 caractères si Nitro est détecté sur ce compte.".to_owned()),
                kind: Kind::Button(Some(Icon::Svg(ICON.to_owned()))),
            },
            Spec {
                key: COLORS.to_owned(), title: "Colorer le compteur à l’approche de la limite".to_owned(),
                description: None, kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
            },
        ]);
        if let Ok(button) = Node::create(COMPOSER, &Component::Button(Button {
            label: "Compteur de caractères".to_owned(), icon: Some(Icon::Svg(ICON.to_owned())),
            style: ButtonStyle::Icon, active: false, disabled: false,
        })) {
            BUTTON.set(mount(Slot::ComposerActions.name(), &button).ok());
        }
        Ok(())
    }

    async fn setting_pressed(key: String) {
        if key == OPEN { open(current_place()).await; }
    }

    async fn setting_changed(key: String, value: Value) {
        if key == COLORS {
            EDITOR.with_borrow_mut(|slot| {
                if let Some(editor) = slot {
                    editor.colors = !matches!(value, Value::Switch(false));
                    let _ = editor.label.update(&count(&editor.draft, editor.colors));
                }
            });
        }
    }

    async fn account_switched(_user: u64) {
        next_tag();
        EDITOR.replace(None);
    }

    async fn ui_event(tag: u32, event: Event, place: Place) {
        if tag == COMPOSER && matches!(event, Event::Press) {
            open(place).await;
            return;
        }
        let Some((base, scope)) = EDITOR.with_borrow(|slot| slot.as_ref().map(|editor| (editor.tag, editor.target))) else { return };
        let Some(action) = tag.checked_sub(base).filter(|&offset| offset < STRIDE) else { return };
        if matches!(event, Event::Dismissed) || !scope.matches(place.channel, place.guild) || foreground_user() != Some(scope.account) {
            EDITOR.replace(None);
            return;
        }
        match (action, event) {
            (INPUT, Event::Input(text) | Event::Submit(text)) => EDITOR.with_borrow_mut(|slot| {
                if let Some(editor) = slot { editor.edit(text); }
            }),
            (INSERT, Event::Press) => {
                let Some(editor) = EDITOR.take() else { return };
                let Some(text) = editor.draft.insertion(target(place), target(current_place())) else { return };
                if insert_composer(text).is_err() && target(current_place()) == Some(scope) {
                    EDITOR.set(Some(editor));
                    toast("Le brouillon est indisponible. Ton texte reste dans le compteur.");
                }
            }
            _ => {}
        }
    }
}
