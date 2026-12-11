/*
 * Midnightcord port of VoiceStats by Moowi.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod stats;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
