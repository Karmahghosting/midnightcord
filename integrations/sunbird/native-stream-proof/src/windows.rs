/*
 * Public Win32 display-affinity API and the Sunbird native library ABI.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use crate::protection::{Desktop, Identity, Status, Window, WindowLease};
use std::{borrow::Cow, ffi::c_void, mem, ptr, sync::Mutex};

type Handle = *mut c_void;
type Reply = unsafe extern "C" fn(slot: *mut c_void, bytes: *const u8, size: usize);
type Response = Cow<'static, str>;
static TARGET: Mutex<Option<WindowLease>> = Mutex::new(None);

const PROPERTY: [u16; 27] = [
    77, 105, 100, 110, 105, 103, 104, 116, 99, 111, 114, 100, 46, 83,
    116, 114, 101, 97, 109, 80, 114, 111, 111, 102, 46, 49, 0,
]; // Midnightcord.StreamProof.1

const GA_ROOT: u32 = 2;
const VER_BUILDNUMBER: u32 = 0x4;
const VER_MAJORVERSION: u32 = 0x2;
const VER_GREATER_EQUAL: u8 = 3;

#[repr(C)]
struct OsVersionInfoExW {
    size: u32,
    major: u32,
    minor: u32,
    build: u32,
    platform_id: u32,
    service_pack: [u16; 128],
    service_pack_major: u16,
    service_pack_minor: u16,
    suite: u16,
    product_type: u8,
    reserved: u8,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcessId() -> u32;
    fn VerSetConditionMask(mask: u64, types: u32, condition: u8) -> u64;
    fn VerifyVersionInfoW(version: *mut OsVersionInfoExW, types: u32, mask: u64) -> i32;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn GetForegroundWindow() -> Handle;
    fn IsWindowVisible(window: Handle) -> i32;
    fn GetAncestor(window: Handle, flags: u32) -> Handle;
    fn GetWindowThreadProcessId(window: Handle, pid: *mut u32) -> u32;
    fn GetWindowDisplayAffinity(window: Handle, affinity: *mut u32) -> i32;
    fn SetWindowDisplayAffinity(window: Handle, affinity: u32) -> i32;
    fn SetPropW(window: Handle, name: *const u16, value: Handle) -> i32;
    fn GetPropW(window: Handle, name: *const u16) -> Handle;
    fn RemovePropW(window: Handle, name: *const u16) -> Handle;
}

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(algorithm: *const c_void, buffer: *mut u8, size: u32, flags: u32) -> i32;
}

struct WindowsDesktop;

fn handle(window: Window) -> Handle {
    ptr::without_provenance_mut(window)
}

impl WindowsDesktop {
    fn owns(&self, window: Window) -> bool {
        self.identity(window).is_some_and(|identity| identity.pid == self.current_pid())
    }
}

impl Desktop for WindowsDesktop {
    fn supports_exclusion(&self) -> bool {
        // Windows releases before version 2004 silently degrade EXCLUDE to MONITOR.
        let mut version = OsVersionInfoExW {
            size: mem::size_of::<OsVersionInfoExW>() as u32,
            major: 10,
            minor: 0,
            build: 19_041,
            platform_id: 0,
            service_pack: [0; 128],
            service_pack_major: 0,
            service_pack_minor: 0,
            suite: 0,
            product_type: 0,
            reserved: 0,
        };
        unsafe {
            let comparison = VerSetConditionMask(0, VER_MAJORVERSION, VER_GREATER_EQUAL);
            let comparison = VerSetConditionMask(comparison, VER_BUILDNUMBER, VER_GREATER_EQUAL);
            VerifyVersionInfoW(&mut version, VER_MAJORVERSION | VER_BUILDNUMBER, comparison) != 0
        }
    }

    fn foreground(&self) -> Option<Window> {
        let foreground = unsafe { GetForegroundWindow() };
        (!foreground.is_null() && unsafe { IsWindowVisible(foreground) } != 0).then(|| foreground.addr())
    }

    fn current_pid(&self) -> u32 {
        unsafe { GetCurrentProcessId() }
    }

    fn identity(&self, window: Window) -> Option<Identity> {
        let window = handle(window);
        if window.is_null() || unsafe { GetAncestor(window, GA_ROOT) } != window {
            return None;
        }
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(window, &mut pid) };
        (pid != 0 && thread != 0).then_some(Identity { pid, thread })
    }

    fn marker(&self, window: Window) -> usize {
        if !self.owns(window) {
            return 0;
        }
        unsafe { GetPropW(handle(window), PROPERTY.as_ptr()) }.addr()
    }

    fn add_marker(&mut self, window: Window, marker: usize) -> bool {
        self.owns(window) && self.marker(window) == 0
            && unsafe { SetPropW(handle(window), PROPERTY.as_ptr(), handle(marker)) } != 0
    }

    fn remove_marker(&mut self, window: Window, marker: usize) {
        if self.owns(window) && self.marker(window) == marker {
            unsafe { RemovePropW(handle(window), PROPERTY.as_ptr()) };
        }
    }

    fn affinity(&self, window: Window) -> Option<u32> {
        if !self.owns(window) {
            return None;
        }
        let mut value = 0;
        (unsafe { GetWindowDisplayAffinity(handle(window), &mut value) } != 0).then_some(value)
    }

    fn set_affinity(&mut self, window: Window, marker: usize, affinity: u32, at_front: bool) -> bool {
        self.owns(window) && self.marker(window) == marker
            && (!at_front || self.foreground() == Some(window))
            && unsafe { SetWindowDisplayAffinity(handle(window), affinity) } != 0
    }
}

fn nonce() -> Option<usize> {
    let mut random = [0_u8; mem::size_of::<usize>()];
    if unsafe { BCryptGenRandom(ptr::null(), random.as_mut_ptr(), random.len() as u32, 2) } != 0 {
        return None;
    }
    let marker = usize::from_ne_bytes(random);
    (marker != 0).then_some(marker)
}

fn answer(callback: Option<Reply>, slot: *mut c_void, run: impl FnOnce() -> Response) {
    let Some(reply) = callback else { return };
    let value = run();
    // Only fixed status names and hexadecimal leases leave the native boundary.
    unsafe { reply(slot, value.as_ptr(), value.len()) };
}

fn action(
    data: *const u8,
    size: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
    run: impl FnOnce(&mut WindowLease, &mut WindowsDesktop) -> Status,
    retained: &[Status],
) {
    answer(callback, slot, || {
        if data.is_null() || size != 16 {
            return Status::Stale.as_str().into();
        }
        // Sunbird keeps this argument alive for the synchronous ABI call.
        let input = unsafe { std::slice::from_raw_parts(data, size) };
        if !input.iter().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')) {
            return Status::Stale.as_str().into();
        }
        let Ok(input) = std::str::from_utf8(input) else { return Status::Stale.as_str().into() };
        let Ok(marker) = usize::from_str_radix(input, 16) else { return Status::Stale.as_str().into() };
        let Ok(mut target) = TARGET.lock() else { return Status::Unavailable.as_str().into() };
        let Some(lease) = target.as_mut().filter(|lease| lease.marker() == marker)
        else { return Status::Stale.as_str().into() };
        let result = run(lease, &mut WindowsDesktop);
        if !retained.contains(&result) {
            *target = None;
        }
        result.as_str().into()
    });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sunbird_native_init(api: *const u32) -> i32 {
    if api.is_null() || unsafe { *api } != 1 {
        return 1;
    }
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn sunbird_native_unload() {
    if let Ok(mut target) = TARGET.lock()
        && let Some(lease) = target.take() {
        lease.unload(&mut WindowsDesktop);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_stream_proof_prepare(
    _data: *const u8,
    size: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
) {
    answer(callback, slot, || {
        if size != 0 {
            return Status::Stale.as_str().into();
        }
        let Ok(mut target) = TARGET.lock() else { return Status::Unavailable.as_str().into() };
        if target.is_some() {
            return Status::Busy.as_str().into();
        }
        let Some(marker) = nonce() else { return Status::Unavailable.as_str().into() };
        match WindowLease::prepare(&mut WindowsDesktop, marker) {
            Ok(lease) => {
                *target = Some(lease);
                format!("ready:{marker:016x}").into()
            }
            Err(status) => status.as_str().into(),
        }
    });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_stream_proof_apply(
    data: *const u8,
    size: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
) {
    action(data, size, callback, slot, WindowLease::apply, &[Status::Active, Status::Busy, Status::RestoreFailed]);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_stream_proof_restore(
    data: *const u8,
    size: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
) {
    action(data, size, callback, slot, WindowLease::restore, &[Status::RestoreFailed]);
}
