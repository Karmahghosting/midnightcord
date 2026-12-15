/*
 * Midnightcord port of the ToneIndicators plugin.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod markup;

#[cfg(any(test, target_arch = "wasm32"))]
mod rules;

#[cfg(target_arch = "wasm32")]
#[path = "../../rendered-message-cache.rs"]
mod rendered_message_cache;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
