/*
 * Window capture privacy for Midnightcord on Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, all(windows, target_arch = "x86_64")))]
mod protection;
#[cfg(all(windows, target_arch = "x86_64"))]
mod windows;
