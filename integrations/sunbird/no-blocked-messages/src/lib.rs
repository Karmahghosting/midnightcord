/*
 * Midnightcord port of NoBlockedMessages by rushii, Samu, jamesbt365, Elvyra and Etorix.
 * Copyright (c) 2022 Vendicated and contributors
 * Based on the Sunbird hooks used by No Blocked Messages by Nachtasyl.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
mod policy;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
