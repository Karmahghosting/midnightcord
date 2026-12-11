/*
 * Midnightcord port of MessageClickActions' edit and reply gestures.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(all(test, not(target_arch = "wasm32")))]
include!("decision.rs");

// The SDK settings derives resolve bindings from the crate root.
#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
