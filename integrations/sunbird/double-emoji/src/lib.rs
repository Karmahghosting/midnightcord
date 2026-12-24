/*
 * Midnightcord port of DoubleEmoji.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../custom-emoji.rs"]
mod custom_emoji;
#[cfg(any(test, target_arch = "wasm32"))]
mod palette;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
