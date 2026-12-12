/*
 * Host operating-system cursors only, using the public Win32 API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::{
    ffi::c_void,
    io::{self, Write},
    mem,
    process::ExitCode,
};

use midnightcord_native_cursors::{Status, SystemCursors, Variant, run_worker, select_cursor};

type Handle = *mut c_void;
use midnightcord_native_cursors::windows_session::{SessionLock, reload_cursors};
use std::ptr;
const SM_CXCURSOR: i32 = 13;
const SM_CYCURSOR: i32 = 14;
const FILE_TYPE_PIPE: u32 = 3;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetStdHandle(kind: u32) -> Handle;
    fn GetFileType(handle: Handle) -> u32;
    fn PeekNamedPipe(pipe: Handle, buffer: *mut u8, size: u32, read: *mut u32, available: *mut u32, left: *mut u32) -> i32;
    fn GetCurrentProcess() -> Handle;
    fn IsProcessInJob(process: Handle, job: Handle, result: *mut i32) -> i32;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn CreateIconFromResourceEx(
        data: *mut u8, size: u32, icon: i32, version: u32, width: i32, height: i32, flags: u32,
    ) -> Handle;
    fn DestroyCursor(handle: Handle) -> i32;
    fn GetSystemMetrics(index: i32) -> i32;
    fn SetSystemCursor(handle: Handle, role: u32) -> i32;
}

struct Cursor(Handle);

impl Drop for Cursor {
    fn drop(&mut self) {
        // This handle was created by CreateIconFromResourceEx without LR_SHARED.
        unsafe { DestroyCursor(self.0) };
    }
}

struct WindowsCursors {
    width: u16,
    height: u16,
}

impl WindowsCursors {
    fn current() -> Self {
        let metric = |index| u16::try_from(unsafe { GetSystemMetrics(index) }).ok()
            .filter(|value| *value > 0).unwrap_or(32);
        Self { width: metric(SM_CXCURSOR), height: metric(SM_CYCURSOR) }
    }
}

impl SystemCursors for WindowsCursors {
    type Cursor = Cursor;

    fn preload(&mut self, asset: &[u8]) -> Option<Cursor> {
        let image = select_cursor(asset, self.width, self.height)?;
        let size = image.bitmap.len().checked_add(4)?;
        // RT_CURSOR begins with a hotspot followed by the image and requires DWORD alignment.
        let mut resource = vec![0_u32; size.div_ceil(4)];
        let bytes = unsafe { std::slice::from_raw_parts_mut(resource.as_mut_ptr().cast::<u8>(), size) };
        bytes[..4].copy_from_slice(&image.hotspot);
        bytes[4..].copy_from_slice(image.bitmap);
        let cursor = unsafe {
            CreateIconFromResourceEx(bytes.as_mut_ptr(), u32::try_from(size).ok()?, 0, 0x0003_0000, 0, 0, 0)
        };
        (!cursor.is_null()).then_some(Cursor(cursor))
    }

    fn can_apply(&mut self) -> bool {
        controller_pipe_is_open(unsafe { GetStdHandle((-10_i32) as u32) })
    }

    fn replace(&mut self, role: u32, cursor: Cursor) -> bool {
        // SetSystemCursor consumes the handle. On failure it is never reused in this worker.
        let cursor = mem::ManuallyDrop::new(cursor);
        unsafe { SetSystemCursor(cursor.0, role) != 0 }
    }

    fn restore(&mut self) -> bool {
        reload_cursors()
    }
}

fn controller_pipe_is_open(pipe: Handle) -> bool {
    let mut available = 0;
    // EOF revokes further cursor writes. Peek only checks the owned reader.
    unsafe {
        PeekNamedPipe(pipe, ptr::null_mut(), 0, ptr::null_mut(), &mut available, ptr::null_mut()) != 0
            && available == 0
    }
}

fn has_control_pipes() -> bool {
    [(-10_i32) as u32, (-11_i32) as u32].into_iter().all(|selector| {
        let handle = unsafe { GetStdHandle(selector) };
        !handle.is_null() && unsafe { GetFileType(handle) } == FILE_TYPE_PIPE
    })
}

fn independently_supervised() -> bool {
    let mut in_job = 1;
    // Refuse to alter the desktop if an owning job could terminate the worker and its controller together.
    unsafe { IsProcessInJob(GetCurrentProcess(), ptr::null_mut(), &mut in_job) != 0 && in_job == 0 }
}
pub fn serve() -> ExitCode {
    let mut arguments = std::env::args_os().skip(1);
    let variant = arguments.next().and_then(|token| Variant::parse(token.to_str()?));
    let Some(variant) = variant.filter(|_| arguments.next().is_none() && has_control_pipes()) else {
        return ExitCode::FAILURE;
    };
    let mut output = io::stdout().lock();
    if !independently_supervised() {
        let _ = output.write_all(&[Status::Unavailable.as_byte()]).and_then(|()| output.flush());
        return ExitCode::FAILURE;
    }
    let _lock = match SessionLock::take() {
        Ok(lock) => lock,
        Err(status) => {
            let _ = output.write_all(&[status.as_byte()]).and_then(|()| output.flush());
            return ExitCode::FAILURE;
        }
    };
    match run_worker(&mut io::stdin().lock(), &mut output, variant, WindowsCursors::current()) {
        Ok(Status::Restored) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use midnightcord_native_cursors::{CursorSession, ROLES};

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreatePipe(read: *mut Handle, write: *mut Handle, attributes: *const c_void, size: u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    #[test]
    fn closing_the_writer_of_a_real_pipe_revokes_permission_to_apply() {
        let (mut read, mut write) = (ptr::null_mut(), ptr::null_mut());
        assert_ne!(unsafe { CreatePipe(&mut read, &mut write, ptr::null(), 0) }, 0);
        let before_close = controller_pipe_is_open(read);
        unsafe { CloseHandle(write) };
        let after_close = controller_pipe_is_open(read);
        unsafe { CloseHandle(read) };
        assert!(before_close);
        assert!(!after_close);
    }

    #[test]
    fn win32_can_decode_all_variants_without_installing_a_cursor() {
        for style in ["modern_shadow", "modern_no_shadow", "classic_shadow", "classic_no_shadow"] {
            for size in ["normal", "large", "xl"] {
                let variant = Variant::parse(&format!("{style}/{size}")).unwrap();
                for pixels in [32, 48, 64, 96, 128, 256] {
                    let mut session = CursorSession::new(WindowsCursors { width: pixels, height: pixels });
                    let cursors = session.preload(variant).unwrap_or_else(|| {
                        panic!("failed to decode {style}/{size} at {pixels} px")
                    });
                    assert_eq!(cursors.len(), ROLES.len());
                    // Dropping private unset cursors never installs them or changes any settings.
                }
            }
        }
    }
}
