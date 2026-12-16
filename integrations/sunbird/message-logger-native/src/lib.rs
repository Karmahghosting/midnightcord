/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../secret-guard/src/detector.rs"]
mod detector;

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../discord-timestamp.rs"]
mod discord_timestamp;

#[cfg(any(test, target_arch = "wasm32"))]
mod anchors;

#[cfg(any(test, target_arch = "wasm32"))]
mod archive;

#[cfg(any(test, target_arch = "wasm32"))]
mod archive_exchange;

#[cfg(any(test, target_arch = "wasm32"))]
mod exclusions;

#[cfg(any(test, target_arch = "wasm32"))]
mod excerpt;

#[cfg(any(test, target_arch = "wasm32"))]
mod excerpt_copy;

#[cfg(any(test, target_arch = "wasm32"))]
mod journal;

#[cfg(any(test, target_arch = "wasm32"))]
mod media;

#[cfg(any(test, target_arch = "wasm32"))]
mod query;

#[cfg(any(test, target_arch = "wasm32"))]
mod source_navigation;

#[cfg(any(test, target_arch = "wasm32"))]
mod diff;

#[cfg(target_arch = "wasm32")]
#[path = "../../message-menu-scope.rs"]
mod message_menu_scope;

#[cfg(target_arch = "wasm32")]
#[allow(dead_code)]
#[path = "../../timestamp-picker/src/timestamp.rs"]
mod timestamp;

#[cfg(target_arch = "wasm32")]
mod plugin;
