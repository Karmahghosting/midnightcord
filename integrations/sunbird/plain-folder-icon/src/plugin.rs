/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use sunbird::plugin::{
    tweaks::{Held, take},
    ui::toast,
};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "enabled", title = "Icône simple des dossiers fermés", default = true)]
    enabled: bool,
}

thread_local! {
    static HELD: RefCell<Option<Held>> = const { RefCell::new(None) };
}

fn refresh(options: Options) -> Result<(), String> {
    HELD.with_borrow_mut(|held| apply(held, options.enabled, take))
        .map_err(|error| format!("Sunbird ne peut pas afficher les icônes de dossier simples sur ce client ({})", error.name()))
}

struct MidnightcordPlainFolderIcon;

#[sunbird_sdk::plugin(
    platform: "desktop",
    settings: Options,
    grants: [],
    enabled: false,
    min_sunbird: "2026.12.13.2208",
    description: "Remplace les miniatures des serveurs dans les dossiers fermés par une icône de dossier.",
    author: "Midnightcord, port de PlainFolderIcon par botato",
    version: "0.1.0",
)]
impl Plugin for MidnightcordPlainFolderIcon {
    async fn init() -> Result<(), String> {
        refresh(Options::load())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(message) = refresh(options) {
            toast(&message);
        }
    }
}
