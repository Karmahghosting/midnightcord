/*
 * Midnightcord port of the QuietHours sound schedule to the Sunbird Rust SDK.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod schedule;

#[cfg(target_arch = "wasm32")]
mod plugin;
