/*
 * Midnightcord port of ClearURLs by adryd and thororen.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod code_spans;

#[cfg(any(test, target_arch = "wasm32"))]
mod tracking;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
