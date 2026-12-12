/*
 * Midnightcord port of the SilentMessageToggle compose-box action.
 * Classic SilentMessageToggle by Nuckyz, CatNoir and Z1xus.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod draft;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
