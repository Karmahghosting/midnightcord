/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../discord-timestamp.rs"]
mod discord_timestamp;

#[cfg(any(test, target_arch = "wasm32"))]
mod friendship;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
