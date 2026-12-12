/*
 * Midnightcord CursorMacOS helper. Kept alive by the controller's pipe, with no startup entry.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(all(windows, target_arch = "x86_64"))]
mod windows;

#[cfg(all(windows, target_arch = "x86_64"))]
fn main() -> std::process::ExitCode {
    windows::serve()
}

#[cfg(not(all(windows, target_arch = "x86_64")))]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::FAILURE
}
