/*
 * Midnightcord port of UserVoiceShow for the Sunbird Rust SDK.
 * Classic UserVoiceShow by Nuckyz, LordElias, omaw and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod roster;

// The SDK settings derives resolve bindings from the crate root.
#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
