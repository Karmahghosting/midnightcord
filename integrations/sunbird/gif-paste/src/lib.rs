/*
 * Midnightcord port of GifPaste for the Sunbird Rust SDK.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#![cfg(target_arch = "wasm32")]

#[derive(sunbird_sdk::Settings)]
#[expect(dead_code, reason = "Sunbird applies the switch directly through the public GifPaste tweak")]
struct Options {
    #[setting(
        key = "gifPaste",
        title = "Insérer le lien du GIF",
        description = "Place le lien du GIF choisi dans le champ du message au lieu de l’envoyer",
        default = true,
        tweak = GifPaste
    )]
    gif_paste: bool,
}

struct MidnightcordGifPaste;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Insère le lien d’un GIF dans le champ du message lors de sa sélection.",
    version: "0.1.0",
    author: "Midnightcord, port de GifPaste par Ven",
    settings: Options,
    enabled: false,
)]
impl Plugin for MidnightcordGifPaste {}
