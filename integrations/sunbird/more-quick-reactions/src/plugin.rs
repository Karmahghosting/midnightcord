/*
 * Midnightcord port of MoreQuickReactions for the Sunbird Rust SDK.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::reaction_count;
use std::cell::RefCell;
use sunbird::plugin::{
    log::{Level, write},
    tweaks::{Held, take},
};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "reactionCount",
        title = "Nombre de réactions rapides",
        description = "Choisis de 1 à 20 émojis dans la barre au survol d’un message",
        default = 5.0
    )]
    reaction_count: f64,
}

thread_local! {
    static REACTIONS: RefCell<Option<(u8, Held)>> = const { RefCell::new(None) };
}

fn update(raw_count: f64) -> Result<(), String> {
    REACTIONS
        .with_borrow_mut(|held| {
            reaction_count::apply(held, raw_count, |count| take(&sunbird_sdk::quick_reactions(count)))
        })
        .map_err(|error| {
            format!("Réactions rapides indisponibles sur ce client : {}", error.name())
        })
}

struct MidnightcordMoreQuickReactions;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Ajoute des émojis à la barre de réactions rapides des messages.",
    version: "0.1.0",
    author: "Midnightcord, port de MoreQuickReactions",
    settings: Options,
    enabled: false,
)]
impl Plugin for MidnightcordMoreQuickReactions {
    async fn init() -> Result<(), String> {
        update(Options::load().reaction_count)
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(message) = update(options.reaction_count) {
            write(Level::Warn, &message);
        }
    }
}
