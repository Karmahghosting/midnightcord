/*
 * Shared ownership and restoration for CursorMacOS.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use crate::Status;
use std::{ffi::c_void, ptr, thread, time::Duration};

type Handle = *mut c_void;
const SPI_SETCURSORS: u32 = 0x0057;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateMutexW(attributes: *const c_void, initial_owner: i32, name: *const u16) -> Handle;
    fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
    fn ReleaseMutex(handle: Handle) -> i32;
    fn CloseHandle(handle: Handle) -> i32;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn SystemParametersInfoW(action: u32, parameter: u32, data: Handle, flags: u32) -> i32;
}

pub struct SessionLock(Handle);

impl SessionLock {
    pub fn take() -> Result<Self, Status> {
        let name: Vec<u16> = "Local\\Midnightcord-CursorMacOS-Session-v1\0".encode_utf16().collect();
        // This kernel mutex is scoped to the Windows terminal session.
        let handle = unsafe { CreateMutexW(ptr::null(), 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(Status::Unavailable);
        }
        match unsafe { WaitForSingleObject(handle, 0) } {
            0 | 0x80 => Ok(Self(handle)), // WAIT_OBJECT_0 / WAIT_ABANDONED
            result => {
                unsafe { CloseHandle(handle) };
                Err(if result == 0x102 { Status::Busy } else { Status::Unavailable })
            }
        }
    }
}

impl Drop for SessionLock {
    fn drop(&mut self) {
        // The worker takes and releases the mutex on this thread.
        unsafe {
            ReleaseMutex(self.0);
            CloseHandle(self.0);
        }
    }
}

pub fn reload_cursors_once() -> bool {
    // Zero flags: Windows reloads the configured cursor scheme without writing settings.
    unsafe { SystemParametersInfoW(SPI_SETCURSORS, 0, ptr::null_mut(), 0) != 0 }
}

pub fn reload_cursors() -> bool {
    for attempt in 0..3 {
        if reload_cursors_once() {
            return true;
        }
        if attempt < 2 {
            thread::sleep(Duration::from_millis(40));
        }
    }
    false
}
