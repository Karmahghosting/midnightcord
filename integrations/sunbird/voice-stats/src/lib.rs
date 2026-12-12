/*
 * Midnightcord port of VoiceStats by Moowi.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod stats;

#[cfg(any(test, target_arch = "wasm32"))]
mod native_view;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
