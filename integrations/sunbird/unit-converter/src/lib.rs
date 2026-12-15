/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
mod converter;

#[cfg(target_arch = "wasm32")]
#[path = "../../message-menu-scope.rs"]
mod message_menu_scope;

#[cfg(target_arch = "wasm32")]
mod plugin;
