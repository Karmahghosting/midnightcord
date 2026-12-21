/*
 * Midnightcord port of SpotifyActivityToggle by thororen.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod filter;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
