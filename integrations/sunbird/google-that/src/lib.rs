/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
mod search_link;

#[cfg(target_arch = "wasm32")]
mod plugin;
