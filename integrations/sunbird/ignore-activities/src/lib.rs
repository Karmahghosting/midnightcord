/*
 * Midnightcord port of IgnoreActivities by Nuckyz and Kylie.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod rules;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
