/*
 * Midnightcord port of ContentWarning by camila314.
 * Copyright (c) 2023 Vendicated, camila314, and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod rules;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
