/*
 * Midnightcord port of BlockKeywords by catcraft and secp192k1.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod rules;

#[cfg(target_arch = "wasm32")]
mod tester;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
