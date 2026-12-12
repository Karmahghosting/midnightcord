/*
 * Midnightcord port of TypingIndicator's channel-row dots.
 * Classic TypingIndicator by Nuckyz, fawn, Sqaaakoi and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod activity;
mod foreground;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
