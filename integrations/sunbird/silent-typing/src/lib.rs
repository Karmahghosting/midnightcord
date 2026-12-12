/*
 * Midnightcord port of SilentTyping's indicator privacy controls.
 * Classic SilentTyping is by Ven, Rini, ImBanana and Etorix.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod policy;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
