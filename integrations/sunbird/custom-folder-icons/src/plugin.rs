/*
 * Midnightcord port of CustomFolderIcons for the Sunbird Rust SDK.
 * Copyright (c) 2024 sadan
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use crate::editor::{
    ADD, BACK, Edit, FIRST_ROW, FOLDER_ID, IMAGE_URL, MAX_STORAGE_BYTES, Overrides, REMOVE, RESET,
    ROOT, SAVE, ViewScope, read_editor_values,
};
use crate::folder_icons::{Icons, MAX_ICON_URL, MountedIcons, numeric_id, parse_icons, update_icons};
use crate::loader::supports_folder_icons;
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    host, json::{Kind as JsonKind, Value as JsonValue},
    settings::{Kind, Spec, Value, define, get},
    storage,
    types::Place,
    ui::{
        Align, Button, ButtonStyle, Component, Dialog, DialogSize, Image, Input, InputStyle,
        Mounted, Node, Scroll, Space, Stack, Text, TextStyle, UiError, open_dialog, set_folder_icon, toast,
    },
};

const CONFIG_KEY: &str = "folderIcons";
const OPEN_KEY: &str = "openFolderIconEditor";
const REFRESH_ACCOUNT: u32 = 1;
const TITLE: &str = "Icônes de dossiers";
const UNKNOWN_ACCOUNT: &str = "Compte Discord actif indisponible.";
const UNSUPPORTED_LOADER: &str = "Icônes de dossiers indisponibles. Utilise une version vérifiée de Sunbird avec le rendu des dossiers corrigé.";
const INVALID_STORAGE: &str = "Impossible de lire les personnalisations de ce compte.";
const LIMIT: &str = "Utilise jusqu’à 32 icônes de dossiers et des liens PNG Discord directs.";
const STORE_FAILED: &str = "Impossible d’enregistrer la personnalisation.";
const UI_FAILED: &str = "Cette version de Discord n’a pas appliqué les nouvelles icônes.";
const BAD_INPUT: &str = "Vérifie l’identifiant numérique du dossier et son lien PNG Discord.";

thread_local! {
    static ICONS: RefCell<MountedIcons<Mounted>> = const { RefCell::new(MountedIcons::new()) };
    static OWNER: Cell<Option<u64>> = const { Cell::new(None) };
    static EXPECTED: Cell<Option<(u64, u64)>> = const { Cell::new(None) };
    static NEXT_SWITCH: Cell<u64> = const { Cell::new(0) };
    static LAST_TAG: Cell<u32> = const { Cell::new(0) };
    static ACTIVE: RefCell<Option<Editor>> = const { RefCell::new(None) };
}

fn account() -> Option<u64> {
    let owner = host::current_user().filter(|&id| id != 0)?;
    EXPECTED.get().is_none_or(|(expected, _)| owner == expected).then_some(owner)
}

fn storage_key(owner: u64) -> String { format!("folder-overrides:v1:{owner}") }

fn read_overrides(owner: u64) -> Option<Overrides> {
    let Some(raw) = storage::get(&storage_key(owner)) else { return Some(Overrides::default()) };
    if raw.len() > MAX_STORAGE_BYTES { return None }
    let body = JsonValue::parse(&raw)?;
    if body.get("version")?.unsigned() != Some(1) { return None }
    let icons = body.get("icons")?;
    if icons.kind() != JsonKind::Object { return None }
    let rows = icons.entries().into_iter().map(|(id, item)| {
        let id = numeric_id(&id)?;
        let url = match item.kind() {
            JsonKind::Null => None,
            JsonKind::Text => Some(item.text()?),
            _ => return None,
        };
        Some((id, url))
    }).collect::<Option<Vec<_>>>()?;
    Overrides::from_pairs(rows)
}

fn base_icons() -> Result<Icons, String> {
    let raw = match get(CONFIG_KEY) {
        Value::Text(value) => value,
        _ => String::new(),
    };
    parse_icons(&raw).map_err(|error| error.map_or_else(|| LIMIT.to_owned(), |line| {
        format!("Ligne {line} : vérifie l’identifiant du dossier et son lien PNG Discord.")
    }))
}

fn require_folder_renderer() -> Result<(), &'static str> {
    supports_folder_icons(&host::sunbird_version()).then_some(()).ok_or(UNSUPPORTED_LOADER)
}

fn apply(owner: Option<u64>, icons: Icons, save: impl FnOnce() -> Result<(), &'static str>) -> Result<(), &'static str> {
    require_folder_renderer()?;
    if account() != owner { return Err(UNKNOWN_ACCOUNT) }
    if OWNER.replace(owner) != owner {
        ICONS.with_borrow_mut(MountedIcons::clear);
    }
    ICONS.with_borrow_mut(|current| update_icons(current, icons, |id, url| {
        set_folder_icon(id, url).map_err(|_| UI_FAILED)
    }, || {
        if account() != owner { return Err(UNKNOWN_ACCOUNT) }
        save()
    }))
}

fn refresh() {
    let owner = account();
    let result = (|| {
        let base = base_icons()?;
        let overrides = owner.map_or_else(|| Some(Overrides::default()), read_overrides).ok_or(INVALID_STORAGE)?;
        let icons = overrides.effective(&base).ok_or(LIMIT)?;
        apply(owner, icons, || Ok(()))?;
        Ok::<_, String>(())
    })();
    if let Err(error) = result { toast(&error) }
}

enum Destination {
    List,
    Add,
    Edit(u64),
}

enum Screen {
    List(Vec<u64>),
    Form { fixed_id: Option<u64>, id: Option<String>, url: Option<String> },
}

struct Editor {
    scope: ViewScope,
    screen: Screen,
    _mounted: Mounted,
}

fn text(tag: u32, text: &str, style: TextStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Text(Text { value: text.to_owned(), style, color: None }))
}

fn button(tag: u32, label: &str, style: ButtonStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button {
        label: label.to_owned(), icon: None, style, active: false, disabled: false,
    }))
}

fn input(tag: u32, label: &str, initial: String) -> Result<Node, UiError> {
    Node::create(tag, &Component::Input(Input {
        initial, placeholder: label.to_owned(), style: InputStyle::Plain, multiline: false,
    }))
}

fn column(tag: u32) -> Result<Node, UiError> {
    Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))
}

impl Editor {
    fn open(owner: u64, destination: Destination, base: &Icons, overrides: &Overrides) -> Result<Self, UiError> {
        let scope = ViewScope::next(owner, LAST_TAG.get()).ok_or(UiError::Failed)?;
        LAST_TAG.set(scope.base);
        let tag = scope.base;
        let root = column(tag + ROOT)?;
        let effective = overrides.effective(base).ok_or(UiError::Failed)?;
        let screen = match destination {
            Destination::List => {
                root.insert(&button(tag + ADD, "Ajouter une icône", ButtonStyle::Primary)?, None);
                let ids = overrides.ids(base);
                if ids.is_empty() {
                    root.insert(&text(tag + ROOT, "Aucune icône personnalisée.", TextStyle::Muted)?, None);
                } else {
                    let list = Node::create(tag + ROOT, &Component::Scroll(Scroll { max_height: Some(360), columns: 1 }))?;
                    for (index, &id) in ids.iter().enumerate() {
                        let row = tag + FIRST_ROW + u32::try_from(index).map_err(|_| UiError::Failed)?;
                        let label = if effective.contains_key(&id) { format!("Dossier {id}") }
                            else { format!("Dossier {id} · icône d’origine") };
                        list.insert(&button(row, &label, ButtonStyle::Ghost)?, None);
                    }
                    root.insert(&list, None);
                }
                Screen::List(ids)
            }
            Destination::Add | Destination::Edit(_) => {
                let fixed_id = if let Destination::Edit(id) = destination { Some(id) } else { None };
                let initial = fixed_id.and_then(|id| effective.get(&id)).cloned().unwrap_or_default();
                if let Some(id) = fixed_id {
                    root.insert(&text(tag + ROOT, &format!("Dossier {id}"), TextStyle::Label)?, None);
                    if !initial.is_empty() && let Ok(image) = Node::create(tag + ROOT, &Component::Image(Image {
                        url: initial.clone(), width: 64, height: 64,
                    })) {
                        root.insert(&image, None);
                    }
                } else {
                    root.insert(&text(tag + ROOT, "Identifiant numérique du dossier", TextStyle::Label)?, None);
                    root.insert(&input(tag + FOLDER_ID, "Identifiant du dossier", String::new())?, None);
                }
                root.insert(&text(tag + ROOT, "Adresse PNG directe du CDN Discord", TextStyle::Label)?, None);
                root.insert(&input(tag + IMAGE_URL, "Lien PNG Discord", initial.clone())?, None);
                root.insert(&button(tag + SAVE, "Enregistrer", ButtonStyle::Primary)?, None);
                if let Some(id) = fixed_id {
                    if effective.contains_key(&id) { root.insert(&button(tag + REMOVE, "Retirer l’icône", ButtonStyle::Secondary)?, None); }
                    if overrides.contains(id) {
                        root.insert(&button(tag + RESET, "Annuler la personnalisation du compte", ButtonStyle::Secondary)?, None);
                    }
                }
                root.insert(&button(tag + BACK, "Retour aux dossiers", ButtonStyle::Ghost)?, None);
                Screen::Form { fixed_id, id: fixed_id.map(|id| id.to_string()), url: Some(initial) }
            }
        };
        let mounted = open_dialog(&Dialog {
            title: TITLE.to_owned(), subtitle: None, size: DialogSize::Medium,
        }, &root, None)?;
        Ok(Self { scope, screen, _mounted: mounted })
    }
}

fn show(owner: u64, destination: Destination) {
    let result = (|| {
        if account() != Some(owner) { return Err(UNKNOWN_ACCOUNT.to_owned()) }
        let base = base_icons()?;
        let overrides = read_overrides(owner).ok_or(INVALID_STORAGE)?;
        if OWNER.get() != Some(owner) {
            apply(Some(owner), overrides.effective(&base).ok_or(LIMIT)?, || Ok(()))?;
        }
        ACTIVE.replace(None);
        let editor = Editor::open(owner, destination, &base, &overrides)
            .map_err(|_| "Impossible d’ouvrir les icônes de dossiers.")?;
        if account() != Some(owner) { return Err(UNKNOWN_ACCOUNT.to_owned()) }
        ACTIVE.set(Some(editor));
        Ok::<_, String>(())
    })();
    if let Err(error) = result { toast(&error) }
}

fn edit(owner: u64, edit: Edit<'_>) {
    let result = (|| {
        if account() != Some(owner) { return Err(UNKNOWN_ACCOUNT.to_owned()) }
        let base = base_icons()?;
        let overrides = read_overrides(owner).ok_or(INVALID_STORAGE)?;
        // A tombstone is only necessary for a rule in the existing settings.
        let edit = match edit {
            Edit::Remove(id) if !base.contains_key(&id) => Edit::Reset(id),
            edit => edit,
        };
        let next = overrides.with_edit(edit).ok_or(LIMIT)?;
        let icons = next.effective(&base).ok_or(LIMIT)?;
        apply(Some(owner), icons, || {
            storage::set(&storage_key(owner), &next.to_storage()).map_err(|_| STORE_FAILED)
        })?;
        Ok::<_, String>(())
    })();
    match result {
        Ok(()) => show(owner, Destination::List),
        Err(error) => toast(&error),
    }
}

enum Action {
    Open(Destination),
    Save(String, String),
    Remove(u64),
    Reset(u64),
    Invalid,
}

fn action(editor: &Editor, relative: u32) -> Option<Action> {
    match &editor.screen {
        Screen::List(ids) => match relative {
            ADD => Some(Action::Open(Destination::Add)),
            row => {
                let index = usize::try_from(row.checked_sub(FIRST_ROW)?).ok()?;
                Some(Action::Open(Destination::Edit(*ids.get(index)?)))
            }
        },
        Screen::Form { fixed_id, id, url } => match relative {
            BACK => Some(Action::Open(Destination::List)),
            REMOVE => Some(Action::Remove((*fixed_id)?)),
            RESET => Some(Action::Reset((*fixed_id)?)),
            SAVE => Some(match (id, url) {
                (Some(id), Some(url)) => Action::Save(id.clone(), url.clone()),
                _ => Action::Invalid,
            }),
            _ => None,
        },
    }
}

fn update_input(editor: &mut Editor, relative: u32, value: String) {
    let Screen::Form { fixed_id, id, url } = &mut editor.screen else { return };
    let bounded = !value.contains(['\0', '\r', '\n']);
    match relative {
        FOLDER_ID if fixed_id.is_none() => *id = (bounded && value.len() <= 24).then_some(value),
        IMAGE_URL => *url = (bounded && value.len() <= MAX_ICON_URL).then_some(value),
        _ => {}
    }
}

struct MidnightcordCustomFolderIcons;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Personnalise les icônes des dossiers de serveurs repliés avec des PNG Discord.",
    version: "0.1.14",
    author: "Midnightcord, port de CustomFolderIcons par sadan",
    enabled: false,
    min_sunbird: "2026.12.13.2208",
)]
impl Plugin for MidnightcordCustomFolderIcons {
    async fn init() -> Result<(), String> {
        if let Err(message) = require_folder_renderer() {
            toast(message);
            return Err(message.to_owned());
        }
        define(&[
            Spec {
                key: OPEN_KEY.to_owned(), title: "Gérer les icônes de dossiers".to_owned(),
                description: Some("Les modifications de l’éditeur s’appliquent au compte actif.".to_owned()),
                kind: Kind::Button(None),
            },
            Spec {
                key: CONFIG_KEY.to_owned(), title: TITLE.to_owned(),
                description: Some("Une ligne par dossier : son identifiant numérique, un espace, puis un lien PNG du CDN Discord.".to_owned()),
                kind: Kind::Multiline(String::new()),
            },
        ]);
        refresh();
        Ok(())
    }

    async fn setting_changed(key: String, _value: Value) {
        if key == CONFIG_KEY {
            ACTIVE.replace(None);
            refresh();
        }
    }

    async fn setting_pressed(key: String) {
        if key != OPEN_KEY { return }
        if let Some(owner) = account() {
            show(owner, Destination::List);
        } else {
            toast(UNKNOWN_ACCOUNT);
        }
    }

    async fn account_switched(owner: u64) {
        ACTIVE.replace(None);
        ICONS.with_borrow_mut(MountedIcons::clear);
        OWNER.set(None);
        let nonce = NEXT_SWITCH.get().wrapping_add(1);
        NEXT_SWITCH.set(nonce);
        EXPECTED.set(Some((owner, nonce)));
        if account() == Some(owner) {
            refresh();
        } else if owner != 0 {
            host::defer(REFRESH_ACCOUNT, nonce);
        }
    }

    async fn deferred(tag: u32, nonce: u64) {
        if tag != REFRESH_ACCOUNT { return }
        for _ in 0..3 {
            let Some((owner, expected)) = EXPECTED.get() else { return };
            if nonce != expected { return }
            if account() == Some(owner) {
                refresh();
                return;
            }
            host::sleep(125).await;
        }
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        let owner = account();
        let response = ACTIVE.with_borrow_mut(|active| {
            let editor = active.as_mut()?;
            if owner != Some(editor.scope.account) {
                *active = None;
                return None;
            }
            let relative = editor.scope.relative(owner, tag)?;
            match event {
                Event::Dismissed if relative == ROOT => { *active = None; None }
                Event::Input(input) | Event::Submit(input) => {
                    update_input(editor, relative, input);
                    None
                }
                Event::Press => action(editor, relative),
                _ => None,
            }
        });
        let Some(owner) = owner else { return };
        match response {
            Some(Action::Open(destination)) => show(owner, destination),
            Some(Action::Save(id, url)) => {
                if let Some((id, url)) = read_editor_values(&id, &url) {
                    edit(owner, Edit::Set(id, url));
                } else { toast(BAD_INPUT); }
            }
            Some(Action::Remove(id)) => edit(owner, Edit::Remove(id)),
            Some(Action::Reset(id)) => edit(owner, Edit::Reset(id)),
            Some(Action::Invalid) => toast(BAD_INPUT),
            None => {}
        }
    }
}
