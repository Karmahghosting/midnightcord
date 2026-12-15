/*
 * Midnightcord port of ForceOwnerCrown by D3SOX and Nickyux.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(target_arch = "wasm32")]
#[path = "../../rendered-message-cache.rs"]
mod rendered_message_cache;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
