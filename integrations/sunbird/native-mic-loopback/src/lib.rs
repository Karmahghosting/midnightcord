/* Midnightcord port of MicLoopbackTester by benjii. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, all(windows, target_arch = "x86_64")))]
mod audio_buffer;
#[cfg(any(test, all(windows, target_arch = "x86_64")))]
mod lifecycle;
#[cfg(all(windows, target_arch = "x86_64"))]
mod windows;
