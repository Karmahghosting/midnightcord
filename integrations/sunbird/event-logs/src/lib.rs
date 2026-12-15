/* Midnightcord EventLogs journals for Sunbird. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
mod mentions;

#[cfg(any(test, target_arch = "wasm32"))]
#[allow(dead_code)]
#[path = "../../timestamp-picker/src/timestamp.rs"]
mod timestamp;

#[cfg(target_arch = "wasm32")]
mod plugin;

#[cfg(any(test, target_arch = "wasm32"))]
mod relations;

#[cfg(target_arch = "wasm32")]
mod relationship_plugin;

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../discord-timestamp.rs"]
mod discord_timestamp;

#[cfg(any(test, target_arch = "wasm32"))]
mod timeouts;

#[cfg(target_arch = "wasm32")]
mod timeout_plugin;

#[cfg(any(test, target_arch = "wasm32"))]
mod members;

#[cfg(target_arch = "wasm32")]
mod member_plugin;

#[cfg(any(test, target_arch = "wasm32"))]
mod timeline;

#[cfg(target_arch = "wasm32")]
mod timeline_plugin;
