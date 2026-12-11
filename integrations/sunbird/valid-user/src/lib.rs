/*
 * Midnightcord port of ValidUser's unknown mention handling for Sunbird.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use sunbird::plugin::tweaks::{Held, take};
use sunbird_sdk::Tweak;

thread_local! {
    static MENTION_PRESET: RefCell<Option<Held>> = const { RefCell::new(None) };
}

struct MidnightcordValidUser;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Ouvre le profil Discord au clic sur une mention encore inconnue.",
    version: "0.1.0",
    author: "Midnightcord, port de ValidUser par Ven et Dolfies",
    enabled: false,
)]
impl Plugin for MidnightcordValidUser {
    async fn init() -> Result<(), String> {
        MENTION_PRESET.with_borrow_mut(|current| {
            if current.is_none() {
                let preset = take(Tweak::OpenUnloadedUsers.name()).map_err(|error| {
                    format!("Cette version ne propose pas l’ouverture des mentions inconnues : {}", error.name())
                })?;
                *current = Some(preset);
            }
            Ok(())
        })
    }
}
