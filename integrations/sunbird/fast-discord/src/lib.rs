/*
 * Midnightcord port of FastDiscord's visual optimization for the Sunbird Rust SDK.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#![cfg(target_arch = "wasm32")]

#[derive(sunbird_sdk::Settings)]
#[expect(
    dead_code,
    reason = "Sunbird applies the message fade switch from the manifest"
)]
struct Options {
    #[setting(
        key = "messageFade",
        title = "Désactiver les fondus des messages",
        description = "Affiche immédiatement les nouveaux messages et retire les messages supprimés sans fondu",
        default = true,
        tweak = NoAnimationMessageFade
    )]
    message_fade: bool,
}

struct MidnightcordFastDiscord;

#[sunbird_sdk::plugin(
    platform: ["windows-x86_64", "linux-x86_64", "macos-x86_64"],
    settings: Options,
    grants: [],
    description: "Réduit les animations du fil de discussion en désactivant les fondus des messages.",
    version: "0.1.0",
    author: "Midnightcord, port de FastDiscord",
    enabled: false,
)]
impl Plugin for MidnightcordFastDiscord {}
