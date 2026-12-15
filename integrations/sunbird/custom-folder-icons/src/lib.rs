/*
 * Midnightcord port of CustomFolderIcons for the Sunbird Rust SDK.
 * Copyright (c) 2024 sadan
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod folder_icons;
#[cfg(any(test, target_arch = "wasm32"))]
mod editor;
#[cfg(any(test, target_arch = "wasm32"))]
mod loader;

// The SDK settings derives resolve bindings from the crate root.
#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
