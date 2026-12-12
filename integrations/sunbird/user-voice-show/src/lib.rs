/*
 * Midnightcord port of UserVoiceShow for the Sunbird Rust SDK.
 * Classic UserVoiceShow by Nuckyz, LordElias, omaw and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod roster;
#[cfg(any(test, target_arch = "wasm32"))]
mod voice_batch;

// The SDK settings derives resolve bindings from the crate root.
#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
