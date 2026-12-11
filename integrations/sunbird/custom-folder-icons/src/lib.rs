/*
 * Midnightcord port of CustomFolderIcons for the Sunbird Rust SDK.
 * Copyright (c) 2024 sadan
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod folder_icons;

// The SDK settings derives resolve bindings from the crate root.
#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
