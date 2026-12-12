/*
 * Midnightcord port of CallTimer for the Sunbird Rust SDK.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod timer;

#[cfg(any(test, target_arch = "wasm32"))]
mod participants;

#[cfg(any(test, target_arch = "wasm32"))]
mod private_call;

#[cfg(all(target_arch = "wasm32", feature = "local-voice-intent"))]
extern crate sunbird_sdk_intent as sunbird_sdk;
#[cfg(all(target_arch = "wasm32", not(feature = "local-voice-intent")))]
extern crate sunbird_sdk_stock as sunbird_sdk;

// The SDK settings derives resolve bindings from the crate root.
#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
