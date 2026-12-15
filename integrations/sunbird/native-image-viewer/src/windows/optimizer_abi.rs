/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{
    ffi::c_void,
    sync::{Arc, Condvar, Mutex, PoisonError, atomic::{AtomicBool, Ordering}},
    thread,
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};

use super::abi::{Reply, valid_ticket, with_request};
use crate::optimizer::{self, Encoded, Error, Format, MAX_BYTES, Options};

const HEADER_BYTES: usize = 32;
const MAX_REQUEST: usize = HEADER_BYTES + 1 + MAX_BYTES.div_ceil(3) * 4;
const CHUNK_BYTES: usize = 192 * 1024;
const RETENTION: Duration = Duration::from_secs(120);
const UNKNOWN: &str = r#"{"error":"unknown-ticket"}"#;

struct Job {
    ticket: u64,
    worker: Arc<Worker>,
}

struct State {
    enabled: bool,
    next_ticket: u64,
    job: Option<Job>,
}

enum Phase {
    Working,
    Ready(Encoded),
    Failed(Error),
    Revoked,
}

struct Worker {
    cancelled: AtomicBool,
    phase: Mutex<Phase>,
    changed: Condvar,
}

static STATE: Mutex<State> = Mutex::new(State { enabled: false, next_ticket: 0, job: None });

fn request(input: &[u8]) -> Option<(Options, &[u8])> {
    if input.len() > MAX_REQUEST { return None; }
    let end = input.iter().take(HEADER_BYTES + 1).position(|&byte| byte == b'\n')?;
    let mut fields = std::str::from_utf8(&input[..end]).ok()?.split(' ');
    if fields.next()? != "IO1" { return None; }
    let maximum = u32::try_from(valid_ticket(fields.next()?.as_bytes())?).ok()?;
    let format = match fields.next()? {
        "png" => Format::Png,
        "jpeg" => Format::Jpeg,
        "webp" => Format::Webp,
        _ => return None,
    };
    let quality = u8::try_from(valid_ticket(fields.next()?.as_bytes())?).ok()?;
    let white_background = match fields.next()? { "white" => true, "black" => false, _ => return None };
    let data = input.get(end + 1..)?;
    let options = Options { maximum, format, quality, white_background };
    (options.valid() && fields.next().is_none() && (16..=MAX_BYTES.div_ceil(3) * 4).contains(&data.len())
        && data.len().is_multiple_of(4)).then_some((options, data))
}

impl Worker {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            cancelled: AtomicBool::new(false), phase: Mutex::new(Phase::Working), changed: Condvar::new(),
        })
    }

    fn cancel(&self) {
        let mut phase = self.phase.lock().unwrap_or_else(PoisonError::into_inner);
        self.cancelled.store(true, Ordering::Release);
        if !matches!(*phase, Phase::Working) { *phase = Phase::Revoked; }
        self.changed.notify_all();
    }

    fn busy(&self) -> bool {
        matches!(*self.phase.lock().unwrap_or_else(PoisonError::into_inner), Phase::Working | Phase::Ready(_))
    }

    fn run(&self, encoded: Vec<u8>, options: Options) {
        let result = std::panic::catch_unwind(|| {
            if self.cancelled.load(Ordering::Acquire) { return Err(Error::Cancelled); }
            let bytes = STANDARD.decode(&encoded).map_err(|_| Error::Input)?;
            drop(encoded);
            optimizer::encode(bytes, options, &self.cancelled)
        }).unwrap_or(Err(Error::Output));
        let mut phase = self.phase.lock().unwrap_or_else(PoisonError::into_inner);
        if self.cancelled.load(Ordering::Acquire) {
            *phase = Phase::Revoked;
            return;
        }
        *phase = match result {
            Ok(result) => Phase::Ready(result),
            Err(error) => Phase::Failed(error),
        };
        if matches!(*phase, Phase::Ready(_)) {
            // The worker stays off the host thread and drops unclaimed image
            // data even if the caller disappears without cancelling the job.
            let (mut phase, _) = self.changed.wait_timeout_while(phase, RETENTION, |phase| {
                matches!(phase, Phase::Ready(_))
            }).unwrap_or_else(PoisonError::into_inner);
            *phase = Phase::Revoked;
        }
    }
}

pub(super) fn set_enabled(enabled: bool) {
    let mut state = STATE.lock().unwrap_or_else(PoisonError::into_inner);
    state.enabled = enabled;
    if let Some(job) = &state.job { job.worker.cancel(); }
}

fn with_job(ticket: Option<u64>, run: impl FnOnce(&Worker) -> String) -> String {
    let state = STATE.lock().unwrap_or_else(PoisonError::into_inner);
    let selected = state.job.as_ref().filter(|job| state.enabled && Some(job.ticket) == ticket
        && !job.worker.cancelled.load(Ordering::Acquire));
    selected.map_or_else(|| UNKNOWN.into(), |job| run(&job.worker))
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_optimize_info(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    with_request(data, size, callback, slot, 3, |bytes| {
        if bytes != b"IO1" { return r#"{"error":"invalid-request"}"#.into(); }
        format!(r#"{{"version":1,"maximumBytes":{MAX_BYTES},"chunkBytes":{CHUNK_BYTES}}}"#)
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_optimize_start(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    with_request(data, size, callback, slot, MAX_REQUEST, |bytes| {
        let Some((options, body)) = request(bytes) else { return r#"{"error":"invalid-request"}"#.into(); };
        let mut state = STATE.lock().unwrap_or_else(PoisonError::into_inner);
        if !state.enabled { return r#"{"error":"unavailable"}"#.into(); }
        if state.job.as_ref().is_some_and(|job| job.worker.busy()) { return r#"{"error":"busy"}"#.into(); }
        let Some(ticket) = state.next_ticket.checked_add(1) else { return r#"{"error":"unavailable"}"#.into(); };
        let mut owned = Vec::new();
        if owned.try_reserve_exact(body.len()).is_err() { return r#"{"error":"size"}"#.into(); }
        owned.extend_from_slice(body);
        let worker = Worker::new();
        let background = Arc::clone(&worker);
        if thread::Builder::new().name("midnightcord-image-optimizer".into())
            .spawn(move || background.run(owned, options)).is_err()
        {
            return r#"{"error":"unavailable"}"#.into();
        }
        state.next_ticket = ticket;
        state.job = Some(Job { ticket, worker });
        format!(r#"{{"id":"{ticket}"}}"#)
    });
}

fn status(worker: &Worker) -> String {
    let phase = worker.phase.lock().unwrap_or_else(PoisonError::into_inner);
    match &*phase {
        Phase::Working => r#"{"status":"working"}"#.into(),
        Phase::Revoked => UNKNOWN.into(),
        Phase::Failed(error) => {
            let code = match error {
                Error::Input => "invalid-image",
                Error::Output => "encode-failed",
                Error::Size => "size",
                Error::Cancelled => "cancelled",
            };
            format!(r#"{{"error":"{code}"}}"#)
        }
        Phase::Ready(result) => format!(
            r#"{{"status":"ready","format":"{}","width":{},"height":{},"originalWidth":{},"originalHeight":{},"bytes":{}}}"#,
            result.format.name(), result.output.width, result.output.height,
            result.original.width, result.original.height, result.bytes.len(),
        ),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_optimize_poll(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    with_request(data, size, callback, slot, 20, |bytes| with_job(valid_ticket(bytes), status));
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_optimize_read(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    with_request(data, size, callback, slot, 30, |bytes| {
        let Some(separator) = bytes.iter().position(|&byte| byte == b' ') else { return UNKNOWN.into(); };
        let offset = &bytes[separator + 1..];
        let start = if offset == b"0" { Some(0) } else { valid_ticket(offset).and_then(|n| usize::try_from(n).ok()) };
        let Some(start) = start.filter(|&value| value < MAX_BYTES && value.is_multiple_of(CHUNK_BYTES)) else {
            return r#"{"error":"invalid-offset"}"#.into();
        };
        with_job(valid_ticket(&bytes[..separator]), |worker| {
            let phase = worker.phase.lock().unwrap_or_else(PoisonError::into_inner);
            let Phase::Ready(result) = &*phase else { return UNKNOWN.into(); };
            let data = result.bytes.get(start..result.bytes.len().min(start + CHUNK_BYTES)).filter(|data| !data.is_empty());
            match data {
                Some(data) => format!(r#"{{"offset":{start},"data":"{}"}}"#, STANDARD.encode(data)),
                None => r#"{"error":"invalid-offset"}"#.into(),
            }
        })
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_optimize_cancel(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    with_request(data, size, callback, slot, 20, |bytes| with_job(valid_ticket(bytes), |worker| {
        worker.cancel();
        r#"{"revoked":true}"#.into()
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    type Export = extern "C" fn(*const u8, usize, Option<Reply>, *mut c_void);

    unsafe extern "C" fn receive(slot: *mut c_void, data: *const u8, size: usize) {
        // SAFETY: call keeps the result buffer and the ABI supplies a readable reply.
        unsafe {
            (*slot.cast::<Vec<u8>>()).extend_from_slice(std::slice::from_raw_parts(data, size));
        }
    }

    fn call(export: Export, data: &str) -> String {
        let mut response = Vec::<u8>::new();
        export(data.as_ptr(), data.len(), Some(receive), (std::ptr::addr_of_mut!(response)).cast());
        String::from_utf8(response).unwrap()
    }

    fn ticket(reply: &str) -> &str { reply.strip_prefix(r#"{"id":""#).unwrap().strip_suffix(r#""}"#).unwrap() }

    #[test]
    fn native_exports_encode_offthread_return_bounded_chunks_and_revoke_the_ticket() {
        set_enabled(false);
        let source = optimizer::tests::fixture(8, 4, |_, _| [120, 45, 98, 255]);
        let request = format!("IO1 64 png 85 white\n{}", STANDARD.encode(&source));
        assert_eq!(call(midnightcord_optimize_start, &request), r#"{"error":"unavailable"}"#);
        set_enabled(true);
        assert!(call(midnightcord_optimize_info, "IO1").contains(r#""version":1"#));
        assert!(call(midnightcord_optimize_start, &request.replace(" 64 ", " 0 ")).contains("invalid-request"));
        let started = call(midnightcord_optimize_start, &request);
        let id = ticket(&started);
        assert!(call(midnightcord_optimize_start, &request).contains("busy"));
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let progress = call(midnightcord_optimize_poll, id);
            if progress.contains(r#""status":"ready""#) { break; }
            assert!(progress.contains(r#""status":"working""#) && Instant::now() < deadline, "{progress}");
            thread::sleep(Duration::from_millis(5));
        }
        let chunk = call(midnightcord_optimize_read, &format!("{id} 0"));
        let prefix = r#"{"offset":0,"data":""#;
        let bytes = STANDARD.decode(chunk.strip_prefix(prefix).unwrap().strip_suffix(r#""}"#).unwrap()).unwrap();
        assert_eq!(optimizer::inspect(&bytes), optimizer::inspect(&source));
        assert!(call(midnightcord_optimize_read, &format!("{id} 1")).contains("invalid-offset"));
        assert!(call(midnightcord_optimize_cancel, id).contains("revoked"));
        assert_eq!(call(midnightcord_optimize_poll, id), UNKNOWN);
        assert_eq!(call(midnightcord_optimize_read, &format!("{id} 0")), UNKNOWN);
        set_enabled(false);
        set_enabled(true);
        assert_eq!(call(midnightcord_optimize_poll, id), UNKNOWN);
        set_enabled(false);
    }
}
