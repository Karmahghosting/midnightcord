/*
 * Midnightcord port of Unindent by Ven.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
#[path = "../../clear-urls/src/code_spans.rs"]
mod code_spans;

#[cfg(any(test, target_arch = "wasm32"))]
mod indent;

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");
