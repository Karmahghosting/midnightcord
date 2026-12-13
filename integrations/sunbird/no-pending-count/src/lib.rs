/* Midnightcord port of Vencord NoPendingCount by amia. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#![cfg(target_arch = "wasm32")]

#[derive(sunbird_sdk::Settings)]
#[expect(dead_code, reason = "Sunbird holds the badge switches while the plugin is active")]
struct Options {
    #[setting(
        key = "hideFriendRequestsCount",
        title = "Masquer le compteur des demandes d’amis",
        default = true,
        tweak = HideFriendRequestCount
    )]
    hide_friend_requests_count: bool,
    #[setting(
        key = "hideMessageRequestsCount",
        title = "Masquer le compteur des demandes de messages",
        default = true,
        tweak = HideMessageRequestCount
    )]
    hide_message_requests_count: bool,
}

struct MidnightcordNoPendingCount;

#[sunbird_sdk::plugin(
    platform: "desktop",
    settings: Options,
    grants: [],
    enabled: false,
    description: "Masque les compteurs des demandes d’amis et de messages. Les demandes restent accessibles.",
    author: "Midnightcord, port de NoPendingCount par amia",
    version: "0.1.0",
)]
impl Plugin for MidnightcordNoPendingCount {}
