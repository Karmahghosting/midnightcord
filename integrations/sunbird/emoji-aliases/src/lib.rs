/*
 * Midnightcord port of the Unicode alias feature of FavEmojiFirst.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod aliases;

#[cfg(target_arch = "wasm32")]
mod plugin;
