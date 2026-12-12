/*
 * Midnightcord port of VoiceStats by Moowi.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod stats;

#[cfg(any(test, target_arch = "wasm32"))]
mod native_view;

#[cfg(any(test, target_arch = "wasm32"))]
mod guild_roster;

#[cfg(all(target_arch = "wasm32", feature = "local-voice-intent"))]
extern crate sunbird_sdk_intent as sunbird_sdk;
#[cfg(all(target_arch = "wasm32", not(feature = "local-voice-intent")))]
extern crate sunbird_sdk_stock as sunbird_sdk;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
