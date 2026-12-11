/*
 * Midnightcord port of QuickMention for the Sunbird Rust SDK.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod mention;

#[cfg(target_arch = "wasm32")]
mod plugin;
