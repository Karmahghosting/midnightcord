/*
 * Midnightcord port of NotificationVolume for the Sunbird Rust SDK.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod volume;

#[cfg(target_arch = "wasm32")]
mod plugin;
