/*
 * Midnightcord port of CustomFolderIcons for the Sunbird Rust SDK.
 * Copyright (c) 2024 sadan
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod folder_icons;

use folder_icons::{MountedIcons, parse_icons, update_icons};
use std::cell::RefCell;
use sunbird::plugin::ui::{Mounted, set_folder_icon, toast};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "folderIcons",
        title = "Icônes de dossiers",
        description = "Une ligne par dossier : son identifiant numérique, un espace, puis un lien PNG du CDN Discord.",
        multiline,
        default = ""
    )]
    folder_icons: String,
}

thread_local! {
    static ICONS: RefCell<MountedIcons<Mounted>> = const { RefCell::new(MountedIcons::new()) };
}

fn update(raw: &str) {
    let icons = match parse_icons(raw) {
        Ok(icons) => icons,
        Err(Some(line)) => {
            toast(&format!("Ligne {line} : vérifie l’identifiant du dossier et son lien PNG Discord."));
            return;
        }
        Err(None) => {
            toast("Utilise jusqu’à 32 icônes de dossiers et des liens PNG Discord directs.");
            return;
        }
    };

    if ICONS.with_borrow_mut(|current| update_icons(current, icons, set_folder_icon)).is_err() {
        toast("Cette version de Discord n’a pas appliqué les nouvelles icônes.");
    }
}

struct MidnightcordCustomFolderIcons;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Personnalise les icônes des dossiers de serveurs repliés avec des PNG Discord.",
    version: "0.1.0",
    author: "Midnightcord, port de CustomFolderIcons par sadan",
    settings: Options,
    enabled: false,
)]
impl Plugin for MidnightcordCustomFolderIcons {
    async fn init() -> Result<(), String> {
        update(&Options::load().folder_icons);
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        update(&options.folder_icons);
    }
}
