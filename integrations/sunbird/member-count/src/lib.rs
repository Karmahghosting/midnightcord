/* Midnightcord port of MemberCount. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
mod counts;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
