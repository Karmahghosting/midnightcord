/*
 * Midnightcord port of ShowTimeoutDuration by Ven and Sqaaakoi.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../discord-timestamp.rs"]
mod discord_timestamp;

#[cfg(any(test, target_arch = "wasm32"))]
mod deadline;

#[cfg(target_arch = "wasm32")]
#[path = "../../message-menu-scope.rs"]
mod message_menu_scope;

#[cfg(target_arch = "wasm32")]
#[path = "../../rendered-message-cache.rs"]
mod rendered_message_cache;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
