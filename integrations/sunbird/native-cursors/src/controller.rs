/*
 * The optional native Sunbird ABI for the isolated cursor worker.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use crate::{REQUEST_BYTES, START, Status, Variant, windows_session::{SessionLock, reload_cursors_once}};
use std::{
    borrow::Cow,
    ffi::c_void,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle, process::CommandExt},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio},
    ptr,
    sync::Mutex,
    time::{Duration, Instant},
};

const HELPER: &[u8] = include_bytes!(env!("MIDNIGHTCORD_CURSOR_WORKER_EXE"));
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const APPROVAL_LIFETIME: Duration = Duration::from_secs(10);
const IMAGE_CHUNK: usize = 512 * 1024;
const MAX_REQUEST: usize = 32;
type Reply = unsafe extern "C" fn(slot: *mut c_void, bytes: *const u8, length: usize);
type Response = Cow<'static, str>;
static APPROVAL: Mutex<Option<Approval>> = Mutex::new(None);

#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(algorithm: *const c_void, buffer: *mut u8, length: u32, flags: u32) -> i32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn PeekNamedPipe(pipe: *mut c_void, buffer: *mut u8, size: u32, read: *mut u32, available: *mut u32, left: *mut u32) -> i32;
}

fn nonce() -> io::Result<String> {
    let mut random = [0_u8; 16];
    if unsafe { BCryptGenRandom(ptr::null(), random.as_mut_ptr(), 16, 2) } != 0 {
        return Err(io::Error::other("random source unavailable"));
    }
    Ok(format!("{:032x}", u128::from_le_bytes(random)))
}

struct ImageFile {
    directory: PathBuf,
    path: PathBuf,
}

impl Drop for ImageFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
        let _ = fs::remove_dir(&self.directory);
    }
}

struct PreparedImage {
    file: File,
    directory: File,
    image: ImageFile,
}

struct Packing {
    prepared: PreparedImage,
    offset: usize,
    reading: bool,
}

impl Packing {
    fn new() -> io::Result<Self> {
        let root = std::env::temp_dir().canonicalize()?;
        let directory = root.join(format!("midnightcord-cursors-{}", nonce()?));
        fs::create_dir(&directory)?;
        let image = ImageFile { path: directory.join("worker.exe"), directory };
        // Keep the new directory open without FILE_SHARE_DELETE so Windows opens the same
        // directory during file verification and process creation.
        let directory = OpenOptions::new().read(true).share_mode(3)
            .custom_flags(0x0200_0000).open(&image.directory)?;
        let file = OpenOptions::new().create_new(true).write(true).share_mode(0).open(&image.path)?;
        Ok(Self { prepared: PreparedImage { file, directory, image }, offset: 0, reading: false })
    }

    fn advance(self) -> io::Result<Phase> {
        let Self { mut prepared, mut offset, reading } = self;
        let end = HELPER.len().min(offset + IMAGE_CHUNK);
        let expected = &HELPER[offset..end];
        if reading {
            verify_chunk(&mut prepared.file, expected, end == HELPER.len())?;
            if end == HELPER.len() {
                return Ok(Phase::Launch(prepared));
            }
        } else {
            prepared.file.write_all(expected)?;
            if end == HELPER.len() {
                let PreparedImage { file, directory, image } = prepared;
                drop(file);
                // Only this bundled byte sequence may execute. The read-only handle denies any
                // writer or delete while Windows verifies and opens that file for execution.
                let file = OpenOptions::new().read(true).share_mode(1).open(&image.path)?;
                return Ok(Phase::Packing(Self { prepared: PreparedImage { file, directory, image }, offset: 0, reading: true }));
            }
        }
        offset = end;
        Ok(Phase::Packing(Self { prepared, offset, reading }))
    }
}

fn verify_chunk(reader: &mut impl Read, expected: &[u8], last: bool) -> io::Result<()> {
    let mut buffer = vec![0_u8; expected.len()];
    reader.read_exact(&mut buffer)?;
    if expected != buffer || (last && reader.read(&mut [0_u8; 1])? != 0) {
        return Err(io::Error::other("cursor worker changed"));
    }
    Ok(())
}

struct Worker {
    child: Child,
    input: Option<ChildStdin>,
    output: ChildStdout,
    armed: bool,
    _image: ImageFile,
}

impl Worker {
    fn launch(prepared: PreparedImage, variant: &str) -> io::Result<Self> {
        let PreparedImage { file, directory, image } = prepared;
        let spawn = Command::new(&image.path)
            .arg(variant)
            .current_dir(&image.directory)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        drop(file);
        drop(directory);
        let mut child = spawn?;
        let input = child.stdin.take().ok_or_else(|| io::Error::other("worker input unavailable"))?;
        let output = child.stdout.take().ok_or_else(|| io::Error::other("worker output unavailable"))?;
        Ok(Self { child, input: Some(input), output, armed: false, _image: image })
    }

    fn send(&mut self, command: &[u8]) -> io::Result<()> {
        self.input.as_mut().ok_or_else(|| io::Error::other("cursor worker closed"))?.write_all(command)
    }

    fn receive(&mut self) -> io::Result<Option<Status>> {
        let mut available = 0;
        // Read a result only when at least one byte is ready on the private pipe.
        let alive = unsafe {
            PeekNamedPipe(self.output.as_raw_handle(), ptr::null_mut(), 0, ptr::null_mut(), &mut available, ptr::null_mut())
        };
        if alive == 0 {
            return Err(io::Error::last_os_error());
        }
        if available == 0 {
            return Ok(None);
        }
        let mut value = [0];
        self.output.read_exact(&mut value)?;
        Status::from_byte(value[0]).map(Some).ok_or_else(|| io::Error::other("invalid worker reply"))
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        // The helper notices EOF even when the controller unloads or Discord exits.
        self.input = None;
    }
}

struct Approval {
    token: String,
    variant: String,
    deadline: Instant,
    phase: Phase,
}

enum Phase {
    Prepare,
    Packing(Packing),
    Launch(PreparedImage),
    Starting(Worker),
    Ready(Worker),
    Applying(Worker),
    Active(Worker),
    Closing { worker: Worker, reason: &'static str },
}

#[derive(Clone, Copy)]
enum Action {
    Poll,
    Arm,
    Stop,
}

type ResultPhase = (Option<Phase>, &'static str);

fn wait(phase: Phase, status: &'static str) -> ResultPhase {
    (Some(phase), status)
}

fn close(mut worker: Worker, reason: &'static str) -> ResultPhase {
    worker.input = None;
    wait(Phase::Closing { worker, reason }, "restoring")
}

fn recovered(exit: ExitStatus, worker: &Worker, reason: &'static str) -> &'static str {
    if !worker.armed || exit.success() {
        return reason;
    }
    // A replacement worker may already own the session. Do not disturb its active variant.
    match SessionLock::take() {
        Ok(_lock) if reload_cursors_once() => reason,
        _ => "restore_failed",
    }
}

impl Phase {
    fn cancel(self, reason: &'static str) -> ResultPhase {
        match self {
            Self::Starting(worker) | Self::Ready(worker) | Self::Applying(worker) | Self::Active(worker) => close(worker, reason),
            Self::Closing { .. } => wait(self, "restoring"),
            _ => (None, reason),
        }
    }

    fn step(self, action: Action, variant: &str, deadline: Instant, now: Instant) -> ResultPhase {
        if matches!(action, Action::Stop) {
            let reason = if matches!(&self, Self::Active(_) | Self::Applying(_)) { "restored" } else { "cancelled" };
            return self.cancel(reason);
        }
        if now >= deadline && !matches!(&self, Self::Active(_) | Self::Closing { .. }) {
            return self.cancel("timeout");
        }
        if matches!(action, Action::Arm) {
            return match self {
                Self::Ready(mut worker) => {
                    // Once the command is sent the helper owns restoration, even if its reply is lost.
                    worker.armed = true;
                    if worker.send(&[START]).is_ok() { wait(Self::Applying(worker), "applying") }
                    else { close(worker, "apply_failed") }
                }
                other => wait(other, "not_ready"),
            };
        }

        match self {
            Self::Prepare => match Packing::new() {
                Ok(packing) => wait(Self::Packing(packing), "preparing"),
                Err(_) => (None, "unavailable"),
            },
            Self::Packing(packing) => match packing.advance() {
                Ok(phase) => wait(phase, "preparing"),
                Err(_) => (None, "unavailable"),
            },
            Self::Launch(prepared) => match Worker::launch(prepared, variant) {
                Ok(worker) if Instant::now() >= deadline => close(worker, "timeout"),
                Ok(mut worker) => {
                    if worker.send(&REQUEST_BYTES).is_ok() { wait(Self::Starting(worker), "preparing") }
                    else { close(worker, "unavailable") }
                }
                Err(_) => (None, "unavailable"),
            },
            Self::Starting(mut worker) => match worker.receive() {
                Ok(None) => wait(Self::Starting(worker), "preparing"),
                Ok(Some(Status::Ready)) => wait(Self::Ready(worker), "ready"),
                Ok(Some(Status::Busy)) => close(worker, "busy"),
                Ok(Some(Status::InvalidAssets)) => close(worker, "invalid_assets"),
                Ok(Some(_)) | Err(_) => close(worker, "unavailable"),
            },
            Self::Ready(worker) => wait(Self::Ready(worker), "ready"),
            Self::Applying(mut worker) => match worker.receive() {
                Ok(None) => wait(Self::Applying(worker), "applying"),
                Ok(Some(Status::Applied)) => wait(Self::Active(worker), "active"),
                Ok(Some(Status::ApplyFailed | Status::Cancelled)) => {
                    worker.armed = false; // The helper confirmed its rollback.
                    close(worker, "apply_failed")
                }
                Ok(Some(_)) | Err(_) => close(worker, "apply_failed"),
            },
            Self::Active(mut worker) => match worker.child.try_wait() {
                Ok(Some(exit)) => (None, recovered(exit, &worker, "restored")),
                Ok(None) => wait(Self::Active(worker), "active"),
                Err(_) => close(worker, "restore_failed"),
            },
            Self::Closing { mut worker, reason } => match worker.child.try_wait() {
                Ok(Some(exit)) => (None, recovered(exit, &worker, reason)),
                Ok(None) | Err(_) => wait(Self::Closing { worker, reason }, "restoring"),
            },
        }
    }
}

fn advance(slot: &mut Option<Approval>, token: &str, action: Action, now: Instant) -> &'static str {
    let Some(approval) = slot.take_if(|approval| approval.token == token) else { return "inactive" };
    let Approval { token, variant, deadline, phase } = approval;
    let (phase, status) = phase.step(action, &variant, deadline, now);
    *slot = phase.map(|phase| Approval { token, variant, deadline, phase });
    status
}

fn start(slot: &mut Option<Approval>, variant: &str, now: Instant) -> Response {
    if Variant::parse(variant).is_none() {
        return "invalid_variant".into();
    }
    if let Some(approval) = slot.as_ref() {
        if !matches!(&approval.phase, Phase::Closing { .. }) {
            return "busy".into();
        }
        let previous = approval.token.clone();
        let status = advance(slot, &previous, Action::Poll, now);
        if slot.is_some() || status == "restore_failed" {
            return if slot.is_some() { "busy" } else { status }.into();
        }
    }
    let Ok(token) = nonce() else { return "unavailable".into() };
    let response = format!("preparing:{token}");
    *slot = Some(Approval {
        token, variant: variant.to_owned(), deadline: now + APPROVAL_LIFETIME, phase: Phase::Prepare,
    });
    response.into()
}

fn with_request(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void, run: impl FnOnce(&str) -> Response) {
    let Some(reply) = callback else { return };
    let value = if !data.is_null() && (1..=MAX_REQUEST).contains(&size) {
        // Sunbird keeps this buffer alive for the duration of this call.
        let bytes = unsafe { std::slice::from_raw_parts(data, size) };
        std::str::from_utf8(bytes).map_or_else(|_| "invalid_request".into(), run)
    } else {
        "invalid_request".into()
    };
    unsafe { reply(slot, value.as_ptr(), value.len()) };
}

fn action(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void, action: Action) {
    with_request(data, size, callback, slot, |token| {
        let Ok(mut approval) = APPROVAL.lock() else { return "unavailable".into() };
        advance(&mut approval, token, action, Instant::now()).into()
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
    // Drop any unfinished file or close the worker's writer. No thread in the DLL waits on exit.
    if let Ok(mut approval) = APPROVAL.lock() {
        *approval = None;
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_cursor_start(
    data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void,
) {
    with_request(data, size, callback, slot, |variant| {
        let Ok(mut approval) = APPROVAL.lock() else { return "unavailable".into() };
        start(&mut approval, variant, Instant::now())
    });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_cursor_poll(
    data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void,
) {
    action(data, size, callback, slot, Action::Poll);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_cursor_arm(
    data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void,
) {
    action(data, size, callback, slot, Action::Arm);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_cursor_stop(
    data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void,
) {
    action(data, size, callback, slot, Action::Stop);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn only_exact_worker_bytes_are_accepted() {
        let mut image = Cursor::new(b"worker");
        assert!(verify_chunk(&mut image, b"wor", false).is_ok());
        assert!(verify_chunk(&mut image, b"ker", true).is_ok());
        assert!(verify_chunk(&mut Cursor::new(b"broken"), b"worker", true).is_err());
        assert!(verify_chunk(&mut Cursor::new(b"worker-extra"), b"worker", true).is_err());
        assert!(verify_chunk(&mut Cursor::new(b"work"), b"worker", true).is_err());
    }

    #[test]
    fn prepare_is_idle_until_polled_and_one_approval_owns_it() {
        let mut slot = None;
        let now = Instant::now();
        let result = start(&mut slot, "modern_shadow/normal", now);
        let token = result.strip_prefix("preparing:").unwrap();
        assert_eq!(token.len(), 32);
        assert!(matches!(slot.as_ref().map(|value| &value.phase), Some(Phase::Prepare)));
        assert_eq!(start(&mut slot, "classic_shadow/normal", now), "busy");
        assert_eq!(advance(&mut slot, token, Action::Arm, now), "not_ready");
        assert_eq!(advance(&mut slot, token, Action::Stop, now), "cancelled");
        assert!(slot.is_none());
        let next = start(&mut slot, "modern_shadow/xl", now);
        assert_ne!(next, result);
        assert_eq!(advance(&mut slot, token, Action::Arm, now), "inactive");
        assert_eq!(advance(&mut slot, token, Action::Stop, now), "inactive");
        assert!(matches!(slot.as_ref().map(|value| &value.phase), Some(Phase::Prepare)));
    }

    #[test]
    fn expiration_revokes_approval_before_any_preparation_or_arm() {
        for action in [Action::Poll, Action::Arm] {
            let mut slot = None;
            let now = Instant::now();
            let response = start(&mut slot, "modern_shadow/normal", now);
            let token = response.strip_prefix("preparing:").unwrap();
            assert_eq!(advance(&mut slot, token, action, now + APPROVAL_LIFETIME), "timeout");
            assert!(slot.is_none());
        }
    }

    #[test]
    fn polls_extract_and_verify_the_worker_without_launching_it() {
        let mut slot = None;
        let now = Instant::now();
        let response = start(&mut slot, "modern_shadow/normal", now);
        let token = response.strip_prefix("preparing:").unwrap();
        let steps = 2 * HELPER.len().div_ceil(IMAGE_CHUNK) + 1;
        for _ in 0..steps {
            assert_eq!(advance(&mut slot, token, Action::Poll, now), "preparing");
        }
        let Some(Phase::Launch(prepared)) = slot.as_ref().map(|value| &value.phase) else {
            panic!("expected verified helper bytes waiting for launch");
        };
        let dir = prepared.image.directory.clone();
        assert!(dir.is_dir());
        assert_eq!(advance(&mut slot, token, Action::Stop, now), "cancelled");
        assert!(!dir.exists());
    }
}
