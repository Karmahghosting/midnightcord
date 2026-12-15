/* Midnightcord port of Vencord ServerListIndicators by Rini. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
include!("counters.rs");

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
