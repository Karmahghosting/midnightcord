/*
 * Midnightcord port of BetterActivities by D3SOX, Arjix, AutumnVN and thororen.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod activity;

#[cfg(target_arch = "wasm32")]
#[path = "../../typing-indicator/src/blocked.rs"]
mod blocked;

#[cfg(target_arch = "wasm32")]
#[path = "../../typing-indicator/src/foreground.rs"]
mod foreground;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
