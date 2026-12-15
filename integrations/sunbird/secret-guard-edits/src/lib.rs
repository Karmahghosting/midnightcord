/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../secret-guard/src/detector.rs"]
mod detector;
#[cfg(any(test, target_arch = "wasm32"))]
mod edits;
#[cfg(target_arch = "wasm32")]
#[path = "../../secret-guard/src/pending_notice.rs"]
mod pending_notice;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
