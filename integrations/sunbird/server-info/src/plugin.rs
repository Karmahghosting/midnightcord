/*
 * Midnightcord port of Vencord ServerInfo by Ven, Nuckyz and Z1xus.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::profile::{self, Asset, PANEL_TAGS, Panel, select_panel};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell as StateCell, RefCell};
use sunbird::plugin::{
    host::current_user,
    stores::{Cell, sql},
    types::Place,
    ui::{
        Action, Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, Image, MenuAction,
        MenuTarget, Mounted, Node, Space, Stack, Text, TextStyle, UiError, add_menu_action,
        open_dialog, toast,
    },
};

const MENU_TAG: u32 = 1;
const TEXT_TAG: u32 = 2;
const FIRST_DIALOG_TAG: u32 = 3;

struct ServerProfile {
    name: String,
    description: Option<String>,
    details: Vec<String>,
    icon: Option<String>,
    banner: Option<String>,
    owner_avatar: Option<String>,
}

impl ServerProfile {
    fn asset(&self, asset: Asset) -> Option<&str> {
        match asset {
            Asset::Icon => self.icon.as_deref(),
            Asset::Banner => self.banner.as_deref(),
            Asset::OwnerAvatar => self.owner_avatar.as_deref(),
        }
    }
}

struct ActiveDialog {
    tag: u32,
    account: u64,
    panel: Panel,
    profile: ServerProfile,
    mounted: Mounted,
}

thread_local! {
    static MENU: RefCell<Option<Action>> = const { RefCell::new(None) };
    static DIALOG: RefCell<Option<ActiveDialog>> = const { RefCell::new(None) };
    static DIALOG_TAG: StateCell<u32> = const { StateCell::new(FIRST_DIALOG_TAG) };
}

fn next_dialog_tag() -> Option<u32> {
    let tag = DIALOG_TAG.get().checked_add(PANEL_TAGS)?;
    if tag > u32::MAX - PANEL_TAGS {
        return None;
    }
    DIALOG_TAG.set(tag);
    Some(tag)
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

fn asset_url(cell: &Cell, guild: u64, asset: Asset) -> Option<String> {
    match cell {
        Cell::Text(hash) => asset.cdn_url(guild, hash),
        _ => None,
    }
}

async fn read_owner(guild: u64, account: u64, owner: u64) -> Option<(Option<String>, Option<String>)> {
    let result = sql(include_str!("owner.sql").to_owned(), vec![
        format!("{guild:020}"), account.to_string(), guild.to_string(), owner.to_string(),
    ]).await.ok()?;
    let [row] = result.rows.as_slice() else { return None; };
    let [nick, global_name, username, member_avatar, user_avatar] = row.as_slice() else { return None; };
    fn hash(cell: &Cell) -> Option<&str> {
        match cell { Cell::Text(value) => Some(value), _ => None }
    }
    let name = [nick, global_name, username].into_iter().find_map(|value| text(value, 100));
    Some((name, profile::owner_avatar(guild, owner, hash(member_avatar), hash(user_avatar))))
}

async fn read_profile(guild: u64, account: u64, dialog_tag: u32) -> Option<ServerProfile> {
    let result = sql(
        include_str!("profile.sql").to_owned(),
        vec![
            format!("{guild:020}"),
            account.to_string(),
            guild.to_string(),
        ],
    )
    .await
    .ok()?;
    let [
        name, description, owner, locale, verification, tier, boosts, created, icon, banner, joined,
        vanity, role_count,
    ] = result.rows.first()?.as_slice()
    else {
        return None;
    };
    let verification = match verification {
        Cell::Integer(value) => profile::verification(*value).map(str::to_owned),
        _ => None,
    };
    let owner = match owner {
        Cell::Text(value) => profile::snowflake(value),
        _ => None,
    };
    if DIALOG_TAG.get() != dialog_tag || current_user() != Some(account) { return None; }
    let (owner_name, owner_avatar) = match owner {
        Some(owner) => read_owner(guild, account, owner).await.unwrap_or_default(),
        None => (None, None),
    };
    let owner = owner.map(|id| match owner_name {
        Some(name) => format!("{name} · {id}"),
        None => id.to_string(),
    });
    let invite = match vanity {
        Cell::Text(code) => profile::vanity_invite(code),
        _ => None,
    };
    let details = [
        ("Identifiant du serveur", Some(guild.to_string())),
        ("Date de création (UTC)", text(created, 10)),
        ("Propriétaire", owner),
        ("Date d’arrivée (UTC)", text(joined, 10)),
        ("Invitation personnalisée", invite),
        ("Langue préférée", text(locale, 16)),
        ("Niveau de vérification", verification),
        ("Niveau de boost", display_number(tier, 3)),
        ("Nombre de boosts", display_number(boosts, i64::MAX)),
        ("Rôles en cache", display_number(role_count, 511)),
    ]
    .into_iter()
    .filter_map(|(label, value)| value.map(|value| format!("{label} : {value}")))
    .collect();
    Some(ServerProfile {
        name: text(name, 100)?,
        description: text(description, 512),
        details,
        icon: asset_url(icon, guild, Asset::Icon),
        banner: asset_url(banner, guild, Asset::Banner),
        owner_avatar,
    })
}

fn insert_text(root: &Node, value: String, style: TextStyle) -> Result<(), UiError> {
    let node = Node::create(TEXT_TAG, &Component::Text(Text { value, style, color: None }))?;
    root.insert(&node, None);
    Ok(())
}

fn insert_button(root: &Node, tag: u32, label: &str) -> Result<(), UiError> {
    let node = Node::create(
        tag,
        &Component::Button(Button {
            label: label.to_owned(),
            icon: None,
            style: ButtonStyle::Secondary,
            active: false,
            disabled: false,
        }),
    )?;
    root.insert(&node, None);
    Ok(())
}

fn show_panel(tag: u32, profile: &ServerProfile, panel: Panel) -> Result<Mounted, UiError> {
    let root = Node::create(
        tag,
        &Component::Column(Stack {
            gap: Space::Sm,
            align: Align::Stretch,
            wrap: false,
        }),
    )?;
    let (subtitle, size) = match panel {
        Panel::Details => {
            if let Some(description) = &profile.description {
                insert_text(&root, description.to_owned(), TextStyle::Muted)?;
            }
            for detail in &profile.details {
                insert_text(&root, detail.to_owned(), TextStyle::Body)?;
            }
            if profile.icon.is_some() {
                insert_button(&root, tag + 1, "Voir l’icône")?;
            }
            if profile.banner.is_some() {
                insert_button(&root, tag + 2, "Voir la bannière")?;
            }
            if profile.owner_avatar.is_some() {
                insert_button(&root, tag + 4, "Voir l’avatar du propriétaire")?;
            }
            ("Infos du serveur", DialogSize::Medium)
        }
        Panel::Preview(asset) => {
            let url = profile.asset(asset).ok_or(UiError::Invalid)?;
            let (width, height) = asset.dimensions();
            let image = Node::create(
                TEXT_TAG,
                &Component::Image(Image {
                    url: url.to_owned(),
                    width,
                    height,
                }),
            )?;
            root.insert(&image, None);
            insert_button(&root, tag + 3, "Retour aux infos")?;
            (asset.title(), DialogSize::Large)
        }
    };
    open_dialog(
        &Dialog {
            title: profile.name.clone(),
            subtitle: Some(subtitle.to_owned()),
            size,
        },
        &root,
        None,
    )
}

fn open_panel(tag: u32, account: u64, panel: Panel, profile: ServerProfile) {
    if current_user() != Some(account) {
        return;
    }
    let (panel, mounted) = match show_panel(tag, &profile, panel) {
        Ok(mounted) => (panel, mounted),
        Err(_) if matches!(panel, Panel::Preview(_)) => {
            toast("L’aperçu n’est pas disponible sur ce client.");
            let Ok(mounted) = show_panel(tag, &profile, Panel::Details) else {
                return;
            };
            (Panel::Details, mounted)
        }
        Err(_) => {
            toast("Impossible d’afficher les informations de ce serveur.");
            return;
        }
    };
    DIALOG.replace(Some(ActiveDialog {
        tag,
        account,
        panel,
        profile,
        mounted,
    }));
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
        let Some(dialog_tag) = next_dialog_tag() else {
            return;
        };
        let profile = read_profile(guild, account, dialog_tag).await;
        if DIALOG_TAG.get() != dialog_tag || current_user() != Some(account) {
            return;
        }
        DIALOG.replace(None);
        let Some(profile) = profile else {
            toast("Les informations de ce serveur ne sont pas disponibles sur cet appareil.");
            return;
        };
        open_panel(dialog_tag, account, Panel::Details, profile);
    }

    async fn account_switched(_user: u64) {
        let _ = next_dialog_tag();
        DIALOG.replace(None);
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        match event {
            Event::Dismissed => {
                if DIALOG.with_borrow(|dialog| dialog.as_ref().is_some_and(|dialog| tag == dialog.tag))
                {
                    DIALOG.replace(None);
                }
            }
            Event::Press => {
                let panel = DIALOG.with_borrow(|dialog| {
                    let dialog = dialog
                        .as_ref()
                        .filter(|dialog| dialog.tag == DIALOG_TAG.get())?;
                    let panel = select_panel(
                        tag,
                        dialog.tag,
                        dialog.account,
                        current_user(),
                        dialog.panel,
                    )?;
                    match panel {
                        Panel::Preview(asset) => dialog.profile.asset(asset).map(|_| panel),
                        Panel::Details => Some(panel),
                    }
                });
                let Some(panel) = panel else {
                    return;
                };
                let Some(next_tag) = next_dialog_tag() else {
                    return;
                };
                let Some(dialog) = DIALOG.take() else {
                    return;
                };
                drop(dialog.mounted);
                open_panel(next_tag, dialog.account, panel, dialog.profile);
            }
            _ => {}
        }
    }
}
