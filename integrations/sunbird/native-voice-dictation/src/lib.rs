/* Midnightcord port of VoiceDictation. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, all(windows, target_arch = "x86_64")))]
mod dictation;
#[cfg(any(test, all(windows, target_arch = "x86_64")))]
#[allow(dead_code)]
#[path = "../../native-mic-loopback/src/lifecycle.rs"]
mod lifecycle;
#[cfg(all(windows, target_arch = "x86_64"))]
mod speech;
#[cfg(all(windows, target_arch = "x86_64"))]
mod windows;
