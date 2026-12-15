/*
 * Midnightcord port of CustomUserColors by mochienya.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use crate::{
    palette::{Palette, color, snowflake},
    rendered_message_cache::{Cache, Scope, fill},
};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell as LocalCell, RefCell};
use sunbird::plugin::{
    host::{current_user, defer},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    storage,
    stores::Cell,
    types::Place,
    ui::{
        Action, Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, Input, InputStyle, MenuAction,
        MenuTarget, Mounted, Node, Rendered, Scroll, Space, Stack, Text, TextStyle, UiError,
        add_menu_action, decorate, open_dialog, toast,
    },
};
use sunbird_sdk::Decoration;

const ENABLED: &str = "customUserColorsEnabled";
const SERVER_COLORS: &str = "customUserColorsInServers";
const MANAGE: &str = "manageAuthorColors";
const TITLE: &str = "Couleurs locales des auteurs";
const MENU_LABEL: &str = "Personnaliser la couleur de cet auteur";
const BAD_COLOR: &str = "Saisis six chiffres hexadécimaux, par exemple #7D8CF8.";
const STORAGE_ERROR: &str = "Impossible de lire ou d’enregistrer les couleurs locales.";
const QUERY: &str = concat!(include_str!("../../rendered-message-scope.sql"), include_str!("cache.sql"));
const DECORATE: u32 = 1;
const READ_CACHE: u32 = 2;
const MENU: u32 = 3;
const INPUT: u32 = 1;
const SAVE: u32 = 2;
const REMOVE: u32 = 3;
const BACK: u32 = 4;
const FIRST_AUTHOR: u32 = 8;
const VIEW_SIZE: u32 = 160;

#[derive(Clone, Copy)]
struct Author {
    id: u64,
    in_server: bool,
}

#[derive(Clone, Copy)]
enum Authority {
    Account(u64),
    UserMenu(Scope),
}

impl Authority {
    fn owner(self) -> u64 {
        match self { Self::Account(owner) => owner, Self::UserMenu(scope) => scope.account }
    }

    fn is_current(self) -> bool {
        enabled() && active_account() == Some(self.owner()) && match self {
            Self::Account(_) => true,
            Self::UserMenu(scope) => Scope::foreground() == Some(scope),
        }
    }
}

enum Screen {
    Manager(Vec<u64>),
    Form { author: u64, previous: Option<u32>, paint: Option<u32> },
}

struct Editor {
    tag: u32,
    authority: Authority,
    screen: Screen,
    _mounted: Mounted,
}

enum EditorAction {
    Select(u64),
    Save { author: u64, previous: Option<u32>, paint: Option<u32> },
    Back,
    BadInput,
}

thread_local! {
    static CACHE: RefCell<Cache<Author>> = RefCell::default();
    static PALETTE: RefCell<Option<(u64, Option<Palette>)>> = const { RefCell::new(None) };
    static EXPECTED: LocalCell<Option<u64>> = const { LocalCell::new(None) };
    static USER_MENU: RefCell<Option<Action>> = const { RefCell::new(None) };
    static OFFER: LocalCell<Option<(Scope, u64)>> = const { LocalCell::new(None) };
    static EDITOR: RefCell<Option<Editor>> = const { RefCell::new(None) };
    static LAST_TAG: LocalCell<u32> = const { LocalCell::new(0) };
}

fn enabled() -> bool { matches!(get(ENABLED), Value::Switch(true)) }

fn in_servers() -> bool { matches!(get(SERVER_COLORS), Value::Switch(true)) }

fn active_account() -> Option<u64> {
    let owner = current_user().filter(|&id| id != 0)?;
    EXPECTED.get().is_none_or(|expected| owner == expected).then_some(owner)
}

fn storage_key(owner: u64) -> String { format!("author-colors:v1:{owner}") }

fn read_palette(owner: u64) -> Option<Palette> { Palette::read(storage::get(&storage_key(owner)).as_deref()) }

fn with_palette<T>(owner: u64, read: impl FnOnce(&Palette) -> T) -> Option<T> {
    PALETTE.with_borrow_mut(|current| {
        if current.as_ref().is_none_or(|(account, _)| *account != owner) {
            *current = Some((owner, read_palette(owner)));
        }
        let (_, palette) = current.as_ref()?;
        palette.as_ref().map(read)
    })
}

fn decode(row: &[Cell]) -> Option<(u64, Option<Author>)> {
    let [Cell::Text(id), Cell::Text(author), Cell::Integer(in_server @ (0 | 1))] = row else { return None; };
    Some((snowflake(id)?, snowflake(author).map(|id| Author { id, in_server: *in_server == 1 })))
}

fn text(tag: u32, value: &str, style: TextStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Text(Text { value: value.to_owned(), style, color: None }))
}

fn button(tag: u32, label: &str, style: ButtonStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button {
        label: label.to_owned(), icon: None, style, active: false, disabled: false,
    }))
}

fn editor(authorization: Authority, palette: &Palette, author: Option<u64>) -> Result<Editor, UiError> {
    let tag = LAST_TAG.get().checked_add(VIEW_SIZE).ok_or(UiError::Failed)?;
    tag.checked_add(VIEW_SIZE - 1).ok_or(UiError::Failed)?;
    LAST_TAG.set(tag);
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;

    let screen = if let Some(author) = author {
        let previous = palette.get(author);
        root.insert(&text(tag, &format!("Auteur {author}"), TextStyle::Label)?, None);
        root.insert(&Node::create(tag + INPUT, &Component::Input(Input {
            initial: previous.map_or_else(String::new, |paint| format!("#{paint:06X}")),
            placeholder: "#7D8CF8".to_owned(), style: InputStyle::Plain, multiline: false,
        }))?, None);
        root.insert(&button(tag + SAVE, "Enregistrer la couleur", ButtonStyle::Primary)?, None);
        if previous.is_some() {
            root.insert(&button(tag + REMOVE, "Retirer la couleur locale", ButtonStyle::Secondary)?, None);
        }
        if matches!(authorization, Authority::Account(_)) {
            root.insert(&button(tag + BACK, "Retour aux couleurs", ButtonStyle::Ghost)?, None);
        }
        Screen::Form { author, previous, paint: previous }
    } else {
        root.insert(&text(tag, "Choisis un auteur dans Discord pour lui ajouter une couleur.", TextStyle::Muted)?, None);
        let mut authors = Vec::new();
        if !palette.is_empty() {
            let list = Node::create(tag, &Component::Scroll(Scroll { max_height: Some(360), columns: 1 }))?;
            for (index, (author, paint)) in palette.entries().enumerate() {
                let row = tag + FIRST_AUTHOR + u32::try_from(index).map_err(|_| UiError::Failed)?;
                list.insert(&button(row, &format!("Auteur {author} · #{paint:06X}"), ButtonStyle::Ghost)?, None);
                authors.push(author);
            }
            root.insert(&list, None);
        }
        Screen::Manager(authors)
    };
    let dialog = Dialog { title: TITLE.to_owned(), subtitle: None, size: DialogSize::Medium };
    let mounted = open_dialog(&dialog, &root, None)?;
    Ok(Editor { tag, authority: authorization, screen, _mounted: mounted })
}

fn show(authorization: Authority, author: Option<u64>) {
    if !authorization.is_current() { return; }
    EDITOR.take();
    let Some(palette) = read_palette(authorization.owner()) else { return toast(STORAGE_ERROR); };
    match editor(authorization, &palette, author) {
        Ok(editor) if authorization.is_current() => EDITOR.set(Some(editor)),
        Ok(_) => {}
        Err(_) => toast("Impossible d’ouvrir les couleurs locales."),
    }
}

fn save(authorization: Authority, author: u64, previous: Option<u32>, paint: Option<u32>) {
    if !authorization.is_current() { return; }
    let owner = authorization.owner();
    let Some(mut palette) = read_palette(owner) else { return toast(STORAGE_ERROR); };
    if palette.get(author) != previous {
        EDITOR.take();
        PALETTE.take();
        CACHE.with_borrow_mut(|cache| cache.refresh(false));
        return toast("La couleur a changé. Rouvre le menu de cet auteur.");
    }
    if !palette.set(author, paint) { return toast("La limite de 128 couleurs locales est atteinte."); }
    if !authorization.is_current() { return; }
    if storage::set(&storage_key(owner), &palette.encode()).is_err()
        || read_palette(owner).as_ref() != Some(&palette) {
        return toast(STORAGE_ERROR);
    }
    EDITOR.take();
    PALETTE.set(Some((owner, Some(palette))));
    CACHE.with_borrow_mut(|cache| cache.refresh(false));
    toast(if paint.is_some() { "Couleur locale enregistrée." } else { "Couleur locale supprimée." });
}

fn handle(editor: &mut Editor, relative: u32, event: Event) -> Option<EditorAction> {
    match (&mut editor.screen, event) {
        (Screen::Manager(authors), Event::Press) => {
            let index = usize::try_from(relative.checked_sub(FIRST_AUTHOR)?).ok()?;
            authors.get(index).copied().map(EditorAction::Select)
        }
        (Screen::Form { paint, .. }, Event::Input(input) | Event::Submit(input)) if relative == INPUT => {
            *paint = color(&input);
            None
        }
        (Screen::Form { author, previous, paint }, Event::Press) => match relative {
            SAVE => Some(paint.map_or(EditorAction::BadInput, |paint| EditorAction::Save {
                author: *author, previous: *previous, paint: Some(paint),
            })),
            REMOVE if previous.is_some() => Some(EditorAction::Save { author: *author, previous: *previous, paint: None }),
            BACK if matches!(editor.authority, Authority::Account(_)) => Some(EditorAction::Back),
            _ => None,
        },
        _ => None,
    }
}

struct MidnightcordCustomUserColors;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Personnalise localement la couleur des messages d’un auteur choisi dans son menu Discord.",
    author: "Midnightcord, port de CustomUserColors par mochienya",
    version: "0.1.0",
)]
impl Plugin for MidnightcordCustomUserColors {
    async fn init() -> Result<(), String> {
        define(&[
            Spec { key: ENABLED.to_owned(), title: "Activer les couleurs locales des auteurs".to_owned(), description: None,
                kind: Kind::Switch(SwitchSpec { default: true, holds: None }) },
            Spec { key: SERVER_COLORS.to_owned(), title: "Appliquer les couleurs locales dans les serveurs".to_owned(), description: None,
                kind: Kind::Switch(SwitchSpec { default: true, holds: None }) },
            Spec { key: MANAGE.to_owned(), title: "Gérer les couleurs locales".to_owned(), description: None, kind: Kind::Button(None) },
        ]);
        let menu = add_menu_action(MENU, MenuTarget::User, &MenuAction {
            row: Choice { label: MENU_LABEL.to_owned(), icon: None, danger: false },
            priority: 0, conditional: true, children: Vec::new(),
        }).map_err(|error| error.name().to_owned())?;
        let decoration = decorate(DECORATE, Decoration::MessageContent.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        USER_MENU.set(Some(menu));
        CACHE.with_borrow_mut(|cache| cache.decoration = Some(decoration));
        Ok(())
    }

    async fn account_switched(account: u64) {
        EXPECTED.set(Some(account));
        EDITOR.take();
        PALETTE.take();
        OFFER.set(None);
        CACHE.with_borrow_mut(|cache| cache.refresh(true));
    }

    async fn setting_changed(_key: String, _value: Value) {
        EDITOR.take();
        OFFER.set(None);
        CACHE.with_borrow_mut(|cache| cache.refresh(!enabled()));
    }

    async fn setting_pressed(key: String) {
        if key == MANAGE && let Some(account) = active_account() { show(Authority::Account(account), None); }
    }

    fn menu_action_visible(tag: u32, target: MenuTarget, user: u64) -> bool {
        if tag != MENU || !matches!(target, MenuTarget::User) { return false; }
        let scope = Scope::foreground().filter(|scope| enabled() && active_account() == Some(scope.account));
        let offer = scope.filter(|_| user >= 10_000_000_000_000_000).map(|scope| (scope, user));
        OFFER.set(offer);
        offer.is_some()
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, user: u64) {
        if tag != MENU || child.is_some() || !matches!(target, MenuTarget::User) { return; }
        if let Some((scope, offered)) = OFFER.take() && offered == user { show(Authority::UserMenu(scope), Some(user)); }
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        let action = EDITOR.with_borrow_mut(|current| {
            let editor = current.as_mut()?;
            if !editor.authority.is_current() {
                *current = None;
                return None;
            }
            let relative = tag.checked_sub(editor.tag).filter(|relative| *relative < VIEW_SIZE)?;
            if relative == 0 && matches!(&event, Event::Dismissed) {
                *current = None;
                return None;
            }
            handle(editor, relative, event).map(|action| (editor.authority, action))
        });
        if let Some((authorization, action)) = action {
            match action {
                EditorAction::Select(author) => show(authorization, Some(author)),
                EditorAction::Save { author, previous, paint } => save(authorization, author, previous, paint),
                EditorAction::Back => show(authorization, None),
                EditorAction::BadInput => toast(BAD_COLOR),
            }
        }
    }

    fn render(tag: u32, message: u64) -> Option<Rendered> {
        if tag != DECORATE || message < 10_000_000_000_000_000 || !enabled() { return None; }
        let scope = Scope::foreground().filter(|scope| active_account() == Some(scope.account))?;
        if with_palette(scope.account, Palette::is_empty)? { return None; }
        let (author, ticket) = CACHE.with_borrow_mut(|cache| cache.lookup(scope, message));
        if let Some(ticket) = ticket { defer(READ_CACHE, ticket); }
        let author = author?;
        if author.in_server && !in_servers() { return None; }
        let paint = with_palette(scope.account, |palette| palette.get(author.id))??;
        Some(Rendered { pieces: Vec::new(), tint: Some(0xff000000 | paint) })
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag == READ_CACHE { fill(&CACHE, tag, ticket, QUERY, decode).await; }
    }
}
