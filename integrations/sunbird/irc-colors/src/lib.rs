/*
 * Midnightcord port of IrcColors by Grzesiek11 and jamesbt365.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod color;

#[cfg(target_arch = "wasm32")]
#[path = "../../rendered-message-cache.rs"]
mod rendered_message_cache;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
