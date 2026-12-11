/*
 * Midnightcord port of Vencord ServerInfo by Ven, Nuckyz and Z1xus.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::profile;
use std::cell::{Cell as StateCell, RefCell};
use sunbird::plugin::{
    host::current_user,
    stores::{Cell, sql},
    types::Place,
    ui::{
        Action, Align, Choice, Component, Dialog, DialogSize, MenuAction, MenuTarget, Mounted,
        Node, Space, Stack, Text, TextStyle, UiError, add_menu_action, open_dialog, toast,
    },
};
use exports::sunbird::plugin::ui_handler::Event;

const MENU_TAG: u32 = 1;
const TEXT_TAG: u32 = 2;
const FIRST_DIALOG_TAG: u32 = 3;

struct ServerProfile {
    name: String,
    description: Option<String>,
    details: Vec<String>,
}

thread_local! {
    static MENU: RefCell<Option<Action>> = const { RefCell::new(None) };
    static DIALOG: RefCell<Option<(u32, Mounted)>> = const { RefCell::new(None) };
    static DIALOG_TAG: StateCell<u32> = const { StateCell::new(FIRST_DIALOG_TAG) };
}

fn next_dialog_tag() -> u32 {
    let tag = DIALOG_TAG.get().wrapping_add(1).max(FIRST_DIALOG_TAG);
    DIALOG_TAG.set(tag);
    tag
}

fn text(cell: &Cell, max_chars: usize) -> Option<String> {
    match cell {
        Cell::Text(value) => profile::label(value, max_chars),
        _ => None,
    }
}

fn display_number(cell: &Cell, max: i64) -> Option<String> {
    match cell {
        Cell::Integer(value) if (0..=max).contains(value) => Some(value.to_string()),
        _ => None,
    }
}

async fn read_profile(guild: u64, account: u64) -> Option<ServerProfile> {
    let result = sql(
        include_str!("profile.sql").to_owned(),
        vec![guild.to_string(), account.to_string()],
    )
    .await
    .ok()?;
    let [name, description, owner, locale, verification, tier, boosts, created] =
        result.rows.first()?.as_slice()
    else {
        return None;
    };
    let verification = match verification {
        Cell::Integer(value) => profile::verification(*value).map(str::to_owned),
        _ => None,
    };
    let owner = match owner {
        Cell::Text(value) => profile::snowflake(value).map(|id| id.to_string()),
        _ => None,
    };
    let details = [
        ("Identifiant du serveur", Some(guild.to_string())),
        ("Date de création (UTC)", text(created, 10)),
        ("Identifiant du propriétaire", owner),
        ("Langue préférée", text(locale, 16)),
        ("Niveau de vérification", verification),
        ("Niveau de boost", display_number(tier, 3)),
        ("Nombre de boosts", display_number(boosts, i64::MAX)),
    ]
    .into_iter()
    .filter_map(|(label, value)| value.map(|value| format!("{label} : {value}")))
    .collect();
    Some(ServerProfile {
        name: text(name, 100)?,
        description: text(description, 512),
        details,
    })
}

fn insert_text(root: &Node, value: String, style: TextStyle) -> Result<(), UiError> {
    let node = Node::create(TEXT_TAG, &Component::Text(Text { value, style, color: None }))?;
    root.insert(&node, None);
    Ok(())
}

fn show_profile(tag: u32, profile: ServerProfile) -> Result<Mounted, UiError> {
    let root = Node::create(
        tag,
        &Component::Column(Stack {
            gap: Space::Sm,
            align: Align::Stretch,
            wrap: false,
        }),
    )?;
    if let Some(description) = profile.description {
        insert_text(&root, description, TextStyle::Muted)?;
    }
    for detail in profile.details {
        insert_text(&root, detail, TextStyle::Body)?;
    }
    open_dialog(&Dialog {
        title: profile.name,
        subtitle: Some("Infos du serveur".to_owned()),
        size: DialogSize::Medium,
    }, &root, None)
}

struct MidnightcordServerInfo;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    description: "Affiche les informations locales d’un serveur depuis son menu contextuel.",
    version: "0.1.0",
    author: "Midnightcord, port de ServerInfo par Ven, Nuckyz et Z1xus",
    enabled: false,
)]
impl Plugin for MidnightcordServerInfo {
    async fn init() -> Result<(), String> {
        let row = MenuAction {
            row: Choice { label: "Infos du serveur".to_owned(), icon: None, danger: false },
            priority: 0,
            conditional: false,
            children: Vec::new(),
        };
        let menu = add_menu_action(MENU_TAG, MenuTarget::Guild, &row).map_err(|error| error.name())?;
        MENU.replace(Some(menu));
        Ok(())
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, guild: u64) {
        if tag != MENU_TAG || child.is_some() || !matches!(target, MenuTarget::Guild) || guild == 0 {
            return;
        }
        let Some(account) = current_user().filter(|&id| id != 0) else {
            return;
        };
        let dialog_tag = next_dialog_tag();
        let profile = read_profile(guild, account).await;
        if DIALOG_TAG.get() != dialog_tag || current_user() != Some(account) {
            return;
        }
        DIALOG.replace(None);
        let Some(profile) = profile else {
            toast("Les informations de ce serveur ne sont pas disponibles sur cet appareil.");
            return;
        };
        match show_profile(dialog_tag, profile) {
            Ok(dialog) => { DIALOG.replace(Some((dialog_tag, dialog))); }
            Err(_) => toast("Impossible d’afficher les informations de ce serveur."),
        }
    }

    async fn account_switched(_user: u64) {
        next_dialog_tag();
        DIALOG.replace(None);
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        if matches!(event, Event::Dismissed)
            && DIALOG.with_borrow(|dialog| dialog.as_ref().is_some_and(|(active_tag, _)| tag == *active_tag))
        {
            DIALOG.replace(None);
        }
    }
}
