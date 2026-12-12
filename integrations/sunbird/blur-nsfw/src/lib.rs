/*
 * Midnightcord port of the BlurNSFW plugin.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod policy;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
