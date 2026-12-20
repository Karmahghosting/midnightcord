/*
 * Midnightcord port of CharacterCounter by thororen and creations.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod counter;

#[cfg(target_arch = "wasm32")]
mod plugin;
