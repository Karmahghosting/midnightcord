/*
 * Midnightcord port of VoiceChannelLog by Sqaaakoi, thororen and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod avatar;
#[cfg(any(test, target_arch = "wasm32"))]
mod blocked_users;
#[cfg(any(test, target_arch = "wasm32"))]
mod journal;
#[cfg(any(test, target_arch = "wasm32"))]
mod private_call;
#[cfg(any(test, target_arch = "wasm32"))]
mod room_feed;
#[cfg(any(test, target_arch = "wasm32"))]
mod soundboard;
#[cfg(any(test, target_arch = "wasm32"))]
#[allow(dead_code)]
#[path = "../../timestamp-picker/src/timestamp.rs"]
mod timestamp;
#[cfg(any(test, target_arch = "wasm32"))]
mod voice_batch;
#[cfg(any(test, target_arch = "wasm32"))]
mod view;

// The SDK settings derives resolve bindings from the crate root.
#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
