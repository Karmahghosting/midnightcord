/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use exports::sunbird::plugin::ui_handler::Event;
use sunbird::plugin::{
    host::current_user,
    settings::{Choice, Kind, Select, Spec, Value, define, get},
    types::{Icon, Place},
    ui::{
        Align, Button, ButtonStyle, Component, Dialog, DialogSize, Input, InputStyle, Mounted,
        Node, Space, Stack, Text, TextStyle, UiError, copy, open_dialog, toast,
    },
};

use crate::search_link::{ENGINES, FORMATS, LinkError, MAX_CUSTOM, prepare};

const OPEN: &str = "openGoogleThat";
const ENGINE: &str = "googleThatEngine";
const FORMAT: &str = "googleThatFormat";
const CUSTOM: &str = "googleThatCustomEngineUrl";
const COPY: u32 = 3;
const QUERY: u32 = 1;
const PREVIEW: u32 = 2;
const TAG_STRIDE: u32 = 4;
const TITLE: &str = "Préparer un lien de recherche";

thread_local! {
    static ACTIVE: RefCell<Option<SearchDialog>> = const { RefCell::new(None) };
    static NEXT_TAG: Cell<u32> = const { Cell::new(TAG_STRIDE) };
}

#[derive(PartialEq, Eq)]
struct Options {
    engine: String,
    format: String,
    custom: String,
}

struct SearchDialog {
    _mounted: Mounted,
    tag: u32,
    account: u64,
    options: Options,
    preview: Node,
    copy: Node,
    link: Option<String>,
}

fn current_account() -> Option<u64> {
    current_user().filter(|&id| id != 0)
}

fn text_setting(key: &str) -> String {
    match get(key) {
        Value::Text(value) => value,
        _ => String::new(),
    }
}

impl Options {
    fn read() -> Self {
        Self {
            engine: text_setting(ENGINE),
            format: text_setting(FORMAT),
            custom: text_setting(CUSTOM),
        }
    }
}

fn label(value: String, style: TextStyle) -> Component {
    Component::Text(Text { value, style, color: None })
}

fn copy_button(disabled: bool) -> Component {
    Component::Button(Button {
        label: "Copier le lien".to_owned(),
        icon: None,
        style: ButtonStyle::Primary,
        active: false,
        disabled,
    })
}

fn show_dialog(account: u64) -> Result<SearchDialog, UiError> {
    let tag = NEXT_TAG.get();
    NEXT_TAG.set(tag.wrapping_add(TAG_STRIDE).max(TAG_STRIDE));
    let root = Node::create(tag, &Component::Column(Stack {
        gap: Space::Sm, align: Align::Stretch, wrap: false,
    }))?;
    root.insert(&Node::create(tag, &label("Texte à rechercher".to_owned(), TextStyle::Label))?, None);
    root.insert(&Node::create(tag + QUERY, &Component::Input(Input {
        initial: String::new(),
        placeholder: "Rechercher…".to_owned(),
        style: InputStyle::Search,
        multiline: false,
    }))?, None);
    let preview = Node::create(tag + PREVIEW, &label(LinkError::Empty.message().to_owned(), TextStyle::Muted))?;
    root.insert(&preview, None);
    let copy = Node::create(tag + COPY, &copy_button(true))?;
    root.insert(&copy, None);

    let mounted = open_dialog(&Dialog {
        title: TITLE.to_owned(),
        subtitle: None,
        size: DialogSize::Medium,
    }, &root, None)?;
    Ok(SearchDialog {
        _mounted: mounted, tag, account, options: Options::read(),
        preview, copy, link: None,
    })
}

fn select(choices: impl IntoIterator<Item = (&'static str, &'static str)>, default: &str) -> Kind {
    Kind::Select(Select {
        options: choices.into_iter().map(|(value, label)| Choice {
            value: value.to_owned(), label: label.to_owned(),
        }).collect(),
        default: default.to_owned(),
    })
}

impl SearchDialog {
    fn edit(&mut self, input: &str) {
        let result = prepare(input, &self.options.engine, &self.options.format, &self.options.custom);
        let preview = match &result {
            Ok(link) => label(link.clone(), TextStyle::Code),
            Err(error) => label(error.message().to_owned(), TextStyle::Muted),
        };
        // Keep copying disabled when the host refuses the updated preview.
        self.link = self.preview.update(&preview).ok().and(result.ok());
        let _ = self.copy.update(&copy_button(self.link.is_none()));
    }
}

struct MidnightcordGoogleThat;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Prépare et copie un lien de recherche depuis les réglages Sunbird.",
    author: "Midnightcord, port de GoogleThat",
    version: "0.1.0",
    enabled: false,
)]
impl Plugin for MidnightcordGoogleThat {
    async fn init() -> Result<(), String> {
        define(&[
            Spec {
                key: ENGINE.to_owned(), title: "Moteur de recherche".to_owned(), description: None,
                kind: select(ENGINES.map(|(engine, _)| (engine, engine)), ENGINES[0].0),
            },
            Spec {
                key: CUSTOM.to_owned(), title: "Adresse du moteur personnalisé".to_owned(),
                description: Some(format!("Facultatif, {MAX_CUSTOM} caractères au maximum. Exemple : https://moteur.example/recherche?q=")),
                kind: Kind::Text(String::new()),
            },
            Spec {
                key: FORMAT.to_owned(), title: "Format du lien".to_owned(), description: None,
                kind: select(FORMATS, FORMATS[0].0),
            },
            Spec {
                key: OPEN.to_owned(), title: TITLE.to_owned(), description: None,
                kind: Kind::Button(Some(Icon::Mana("MagnifyingGlass".to_owned()))),
            },
        ]);
        Ok(())
    }

    async fn setting_pressed(key: String) {
        if key != OPEN {
            return;
        }
        let Some(account) = current_account() else {
            toast("Compte Discord actif indisponible.");
            return;
        };
        ACTIVE.replace(None);
        match show_dialog(account) {
            Ok(dialog) if current_account() == Some(account) => ACTIVE.set(Some(dialog)),
            Ok(_) => {}
            Err(_) => toast("Impossible d’ouvrir GoogleThat."),
        }
    }

    async fn setting_changed(key: String, _value: Value) {
        if matches!(key.as_str(), ENGINE | FORMAT | CUSTOM) {
            ACTIVE.replace(None);
        }
    }

    async fn account_switched(_user: u64) {
        ACTIVE.replace(None);
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        let Some((started_tag, account)) = ACTIVE.with_borrow(|active| {
            active.as_ref().map(|dialog| (dialog.tag, dialog.account))
        }) else { return; };
        let Some(relative) = tag.checked_sub(started_tag).filter(|&tag| tag <= COPY)
        else { return; };
        if current_account() != Some(account) || matches!((relative, &event), (0, Event::Dismissed)) {
            ACTIVE.replace(None);
            return;
        }
        match (relative, event) {
            (QUERY, Event::Input(input) | Event::Submit(input)) => ACTIVE.with_borrow_mut(|active| {
                if let Some(dialog) = active { dialog.edit(&input); }
            }),
            (COPY, Event::Press) => {
                let options = Options::read();
                let Some(dialog) = ACTIVE.take() else { return; };
                if options == dialog.options && current_account() == Some(account)
                    && let Some(link) = dialog.link.as_deref()
                {
                    copy(link);
                    toast("Lien de recherche copié.");
                }
            }
            _ => {}
        }
    }
}
