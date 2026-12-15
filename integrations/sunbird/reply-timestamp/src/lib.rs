/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../discord-timestamp.rs"]
mod discord_timestamp;

#[cfg(any(test, target_arch = "wasm32"))]
mod timestamps;

#[cfg(target_arch = "wasm32")]
#[path = "../../rendered-message-cache.rs"]
mod rendered_message_cache;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
