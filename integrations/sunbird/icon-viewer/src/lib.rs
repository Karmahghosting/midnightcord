/*
 * Midnightcord port of the IconViewer settings catalogue.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod catalog;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
