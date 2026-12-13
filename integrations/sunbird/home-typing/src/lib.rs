/* Midnightcord port of Vencord HomeTyping by Samwich. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
mod activity;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
