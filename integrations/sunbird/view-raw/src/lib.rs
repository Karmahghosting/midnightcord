/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../secret-guard/src/detector.rs"]
mod detector;

#[cfg(target_arch = "wasm32")]
#[path = "../../message-menu-scope.rs"]
mod message_menu_scope;

#[cfg(any(test, target_arch = "wasm32"))]
mod redaction;

#[cfg(target_arch = "wasm32")]
mod plugin;
