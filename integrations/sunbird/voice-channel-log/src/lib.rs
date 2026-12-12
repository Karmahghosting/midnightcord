/*
 * Midnightcord port of VoiceChannelLog by Sqaaakoi, thororen and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod journal;
mod room_feed;
mod soundboard;
mod voice_batch;

// The SDK settings derives resolve bindings from the crate root.
#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
