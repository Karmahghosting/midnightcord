/*
 * Midnightcord port of HideMessages by yash.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../message-menu-scope.rs"]
mod message_menu_scope;

#[cfg(any(test, target_arch = "wasm32"))]
mod session;

#[cfg(target_arch = "wasm32")]
mod plugin;
