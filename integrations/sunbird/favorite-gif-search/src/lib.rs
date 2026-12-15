/*
 * Midnightcord port of FavoriteGifSearch by Aria.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod folders;
#[cfg(any(test, target_arch = "wasm32"))]
mod picker;
#[cfg(any(test, target_arch = "wasm32"))]
mod search;

#[cfg(target_arch = "wasm32")]
mod plugin;

#[cfg(target_arch = "wasm32")]
#[allow(dead_code)]
#[path = "../../timestamp-picker/src/timestamp.rs"]
mod timestamp;
