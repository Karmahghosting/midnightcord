/*
 * Midnightcord port of CallTimer for the Sunbird Rust SDK.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod timer;

#[cfg(target_arch = "wasm32")]
mod plugin;
