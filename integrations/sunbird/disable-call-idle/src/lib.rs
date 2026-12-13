/* Midnightcord port of DisableCallIdle by Nuckyz. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#![cfg(target_arch = "wasm32")]

#[derive(sunbird_sdk::Settings)]
#[expect(dead_code, reason = "Sunbird keeps the native timers disabled while the switches are held")]
struct Options {
    #[setting(
        key = "keepDmCalls",
        title = "Garder les appels privés ouverts en solo",
        default = true,
        tweak = KeepDmCalls
    )]
    keep_dm_calls: bool,
    #[setting(
        key = "keepGuildCalls",
        title = "Désactiver le déplacement vocal pour inactivité",
        default = true,
        tweak = NoAfkMove
    )]
    keep_guild_calls: bool,
}

struct MidnightcordDisableCallIdle;

#[sunbird_sdk::plugin(
    platform: "desktop",
    settings: Options,
    grants: [],
    enabled: false,
    description: "Désactive la fin des appels privés en solo et le déplacement ou la déconnexion pour inactivité en vocal de serveur.",
    author: "Midnightcord, port de DisableCallIdle par Nuckyz",
    version: "0.1.0",
)]
impl Plugin for MidnightcordDisableCallIdle {}
