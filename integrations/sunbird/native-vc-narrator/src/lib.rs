/*
 * Midnightcord port of VcNarrator by Vendicated and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, all(windows, target_arch = "x86_64")))]
mod phrase;
#[cfg(any(test, all(windows, target_arch = "x86_64")))]
mod lease;
#[cfg(all(windows, target_arch = "x86_64"))]
mod sapi;
