/*
 * Midnightcord port of RPCEditor by Nyako and nin0dev.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod editor;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
