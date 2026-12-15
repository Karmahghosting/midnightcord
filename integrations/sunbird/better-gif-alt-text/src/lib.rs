/* Midnightcord port of BetterGifAltText by Ven. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
mod captions;
#[cfg(any(test, target_arch = "wasm32"))]
mod cache;

#[cfg(target_arch = "wasm32")]
mod plugin;
