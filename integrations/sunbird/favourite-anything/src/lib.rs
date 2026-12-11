/*
 * Midnightcord port of FavouriteAnything's media actions for the Sunbird Rust SDK.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use sunbird::plugin::tweaks::{Held, take};
use sunbird_sdk::Tweak;

thread_local! {
    static MEDIA_FAVOURITES: RefCell<Option<Held>> = const { RefCell::new(None) };
}

struct MidnightcordFavouriteAnything;

#[sunbird_sdk::plugin(
    platform: ["windows-x86_64", "linux-x86_64"],
    grants: [],
    description: "Ajoute l’étoile des favoris GIF aux images, liens d’images et vidéos.",
    version: "0.1.0",
    author: "Midnightcord, port de FavouriteAnything par nin0dev et davri",
    enabled: false,
)]
impl Plugin for MidnightcordFavouriteAnything {
    async fn init() -> Result<(), String> {
        MEDIA_FAVOURITES.with_borrow_mut(|current| {
            if current.is_none() {
                // Discord manages each addition when the user clicks its native star.
                let preset = take(Tweak::FavoriteMedia.name()).map_err(|error| {
                    format!("Les favoris multimédias ne sont pas disponibles sur ce client : {}", error.name())
                })?;
                *current = Some(preset);
            }
            Ok(())
        })
    }
}
