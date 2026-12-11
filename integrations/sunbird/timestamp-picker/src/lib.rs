/*
 * Midnightcord port of the SendTimestamps composer picker.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod timestamp;

#[cfg(target_arch = "wasm32")]
mod plugin;
