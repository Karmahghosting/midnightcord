/*
 * Midnightcord port of Signature by Vendicated and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod draft;
#[cfg(target_arch = "wasm32")]
mod plugin;
