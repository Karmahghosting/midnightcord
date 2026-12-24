/*
 * Midnightcord port of SuperReactionTweaks by ant0n and FieryFlames.
 * Copyright (c) 2023 Vendicated, ant0n, FieryFlames and contributors
 * Native tweak design based on Sunbird's Always Super by Vimjoyer.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod gate;

#[cfg(any(test, target_arch = "wasm32"))]
mod animation;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
