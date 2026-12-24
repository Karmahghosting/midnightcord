/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::counter::{Draft, Target, native_count};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    host::{current_user, foreground_user},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    stores::{self, sql},
    types::{Icon, Place},
    ui::{
        Align, Button, ButtonStyle, Component, Decorator, Dialog, DialogSize, Input, InputStyle, Mounted,
        Node, Piece, Rendered, Space, Stack, Text, TextStyle, UiError, current_place, decorate,
        insert_composer, mount, open_dialog, toast,
    },
};
use sunbird_sdk::Slot;

const COMPOSER: u32 = 1;
const NATIVE: u32 = 2;
const INPUT: u32 = 1;
const COUNT: u32 = 2;
const INSERT: u32 = 3;
const STRIDE: u32 = 4;
const OPEN: &str = "openCharacterCounter";
const COLORS: &str = "colorEffects";
const ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M4 3h16v5h-2V5h-5v10h2v2H9v-2h2V5H6v3H4V3zm-1 16h18v2H3v-2z"/></svg>"#;
const PREMIUM: &str = include_str!("premium.sql");

thread_local! {
    static LIVE: RefCell<Option<Decorator>> = const { RefCell::new(None) };
    static COLOR_EFFECTS: Cell<bool> = const { Cell::new(true) };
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

fn count(draft: &Draft) -> Component {
    Component::Text(Text { value: draft.label(), style: TextStyle::Heading, color: draft.color(COLOR_EFFECTS.get()) })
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
    label: Node,
    confirm: Node,
}

impl Editor {
    fn show(tag: u32, target: Target, premium: Option<i64>) -> Result<Self, UiError> {
        let draft = Draft::new(target, premium);
        let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
        root.insert(&Node::create(tag + INPUT, &Component::Input(Input {
            initial: String::new(), placeholder: "Écris ou colle ton texte ici…".to_owned(),
            style: InputStyle::Plain, multiline: true,
        }))?, None);
        let label = Node::create(tag + COUNT, &count(&draft))?;
        root.insert(&label, None);
        // Keep the action out of the default footer. Enter edits the text and never inserts it.
        let confirm = Node::create(tag + INSERT, &insert_button(&draft))?;
        root.insert(&confirm, None);
        let dialog = open_dialog(&Dialog {
            title: "Compteur de caractères".to_owned(),
            subtitle: Some("Seul le texte de cette fenêtre est compté. L’insertion se fait au curseur du brouillon.".to_owned()),
            size: DialogSize::Medium,
        }, &root, None)?;
        Ok(Self { _dialog: dialog, tag, target, draft, label, confirm })
    }

    fn edit(&mut self, text: String) {
        let ready = self.draft.ready();
        self.draft.edit(text);
        let _ = self.label.update(&count(&self.draft));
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
    description: "Affiche le nombre de caractères et la limite sous le message en cours de rédaction sur les versions compatibles.",
    author: "Midnightcord, port de CharacterCounter par thororen et creations",
    version: "0.1.0",
)]
impl Plugin for MidnightcordCharacterCounter {
    async fn init() -> Result<(), String> {
        // The host drops all resources on disable. A fresh registration also releases
        // the previous one if the same instance is initialized again.
        next_tag();
        EDITOR.set(None);
        BUTTON.set(None);
        LIVE.set(None);
        define(&[
            Spec {
                key: OPEN.to_owned(), title: "Ouvrir la fenêtre de rédaction".to_owned(),
                description: Some("Cette fenêtre compte son propre texte et permet de l’insérer dans le brouillon.".to_owned()),
                kind: Kind::Button(Some(Icon::Svg(ICON.to_owned()))),
            },
            Spec {
                key: COLORS.to_owned(), title: "Colorer le compteur à l’approche de la limite".to_owned(),
                description: Some("La fenêtre de rédaction utilise ces couleurs. La barre de saisie conserve les couleurs de Discord.".to_owned()),
                kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
            },
        ]);
        COLOR_EFFECTS.set(!matches!(get(COLORS), Value::Switch(false)));
        // The pinned SDK predates Decoration::ComposerCount. The WIT name is stable
        // and older hosts refuse it with NotFoundInThisBuild.
        if let Ok(decoration) = decorate(NATIVE, "composer-count", 0) {
            LIVE.set(Some(decoration));
        } else if let Ok(button) = Node::create(COMPOSER, &Component::Button(Button {
            label: "Compteur de caractères".to_owned(), icon: Some(Icon::Svg(ICON.to_owned())),
            style: ButtonStyle::Icon, active: false, disabled: false,
        })) {
            BUTTON.set(mount(Slot::ComposerActions.name(), &button).ok());
        }
        Ok(())
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if tag != NATIVE || LIVE.with_borrow(Option::is_none) { return None; }
        let (text, color) = native_count(id, COLOR_EFFECTS.get())?;
        Some(Rendered { pieces: vec![Piece { text, color, icons: Vec::new() }], tint: None })
    }

    async fn setting_pressed(key: String) {
        if key == OPEN { open(current_place()).await; }
    }

    async fn setting_changed(key: String, value: Value) {
        if key == COLORS && let Value::Switch(enabled) = value {
            COLOR_EFFECTS.set(enabled);
            LIVE.with_borrow(|slot| {
                if let Some(decoration) = slot { decoration.invalidate(None); }
            });
            EDITOR.with_borrow(|slot| {
                if let Some(editor) = slot {
                    let _ = editor.label.update(&count(&editor.draft));
                }
            });
        }
    }

    async fn account_switched(_user: u64) {
        next_tag();
        EDITOR.replace(None);
    }

    async fn ui_event(tag: u32, event: Event, place: Place) {
        if tag == COMPOSER && matches!(event, Event::Press) && BUTTON.with_borrow(Option::is_some) {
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
