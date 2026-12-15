/*
 * Midnightcord port of SecretGuard for the public Sunbird SDK.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod detector;
#[cfg(any(test, target_arch = "wasm32"))]
mod notice;
#[cfg(any(test, target_arch = "wasm32"))]
mod pending_notice;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
