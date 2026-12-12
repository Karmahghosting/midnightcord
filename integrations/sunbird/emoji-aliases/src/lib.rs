/*
 * Midnightcord port of the Unicode alias feature of FavEmojiFirst.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod aliases;

#[cfg(any(test, target_arch = "wasm32"))]
mod manager;

#[cfg(target_arch = "wasm32")]
mod plugin;
#[cfg(target_arch = "wasm32")]
mod settings_ui;
