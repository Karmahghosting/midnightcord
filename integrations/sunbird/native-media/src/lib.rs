// SPDX-License-Identifier: GPL-3.0-or-later

#[cfg(windows)]
mod transport;

#[cfg(windows)]
use std::ffi::c_void;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MAX_REQUEST: usize = 1024;
const MAX_SOURCE_LENGTH: usize = 160;
const MAX_SOURCES: usize = 24;
const MAX_POSITION_MS: u64 = 86_400_000;
const JOB_TIMEOUT: Duration = Duration::from_millis(2500);

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Sources {},
    Snapshot {
        source: String,
    },
    Control {
        source: String,
        revision: String,
        action: Action,
    },
    Seek {
        source: String,
        revision: String,
        #[serde(rename = "positionMs")]
        position_ms: u64,
    },
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Play,
    Pause,
    Previous,
    PreviousOrRestart,
    Next,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SeekRange {
    first_ms: u64,
    last_ms: u64,
    revision: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    source: String,
    title: String,
    artist: String,
    album: String,
    revision: String,
    playing: bool,
    playback_rate: f64,
    position_ms: Option<u64>,
    duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    seek: Option<SeekRange>,
    play: bool,
    pause: bool,
    previous: bool,
    restart: bool,
    next: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Failure {
    Unavailable,
    NoSource,
    SourceChanged,
    Disabled,
    Busy,
    Cancelled,
    TimedOut,
    InvalidRequest,
}

type Result<T> = std::result::Result<T, Failure>;

fn valid_source(source: &str) -> bool {
    !source.is_empty()
        && source.len() <= MAX_SOURCE_LENGTH
        && source.trim() == source
        && source.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'!' | b' ')
        })
}

fn valid_revision(revision: &str) -> bool {
    revision.len() == 16
        && revision.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn read_request(bytes: &[u8]) -> Result<Request> {
    if bytes.is_empty() || bytes.len() > MAX_REQUEST {
        return Err(Failure::InvalidRequest);
    }
    let request = serde_json::from_slice(bytes).map_err(|_| Failure::InvalidRequest)?;
    match &request {
        Request::Snapshot { source } if !valid_source(source) => Err(Failure::InvalidRequest),
        Request::Control {
            source, revision, ..
        } if !valid_source(source) || !valid_revision(revision) => Err(Failure::InvalidRequest),
        Request::Seek { source, revision, position_ms }
            if !valid_source(source) || !valid_revision(revision) || *position_ms > MAX_POSITION_MS =>
        {
            Err(Failure::InvalidRequest)
        }
        _ => Ok(request),
    }
}

struct Ticket {
    id: u64,
    cancelled: AtomicBool,
    deadline: Instant,
}

impl Ticket {
    fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(Failure::Cancelled);
        }
        if Instant::now() >= self.deadline {
            return Err(Failure::TimedOut);
        }
        Ok(())
    }
}

struct Job {
    ticket: Arc<Ticket>,
    outcome: Option<Result<Value>>,
}

struct State {
    enabled: bool,
    next: u64,
    job: Option<Job>,
}

static STATE: Mutex<State> = Mutex::new(State {
    enabled: false,
    next: 0,
    job: None,
});

impl State {
    fn invalidate(&mut self, enabled: bool) {
        self.enabled = enabled;
        if let Some(job) = &self.job {
            job.ticket.cancelled.store(true, Ordering::Release);
            if job.outcome.is_some() {
                self.job = None;
            }
        }
    }

    fn enqueue(&mut self) -> Result<Arc<Ticket>> {
        if !self.enabled {
            return Err(Failure::Disabled);
        }
        if self.job.is_some() {
            return Err(Failure::Busy);
        }
        self.next = self.next.checked_add(1).ok_or(Failure::Unavailable)?;
        let ticket = Arc::new(Ticket {
            id: self.next,
            cancelled: AtomicBool::new(false),
            deadline: Instant::now() + JOB_TIMEOUT,
        });
        self.job = Some(Job {
            ticket: ticket.clone(),
            outcome: None,
        });
        Ok(ticket)
    }

    fn complete(&mut self, id: u64, outcome: Result<Value>) {
        if let Some(job) = self.job.as_mut().filter(|job| job.ticket.id == id) {
            if job.ticket.cancelled.load(Ordering::Acquire) || !self.enabled {
                self.job = None;
            } else {
                job.outcome = Some(outcome);
            }
        }
    }

    fn poll(&mut self, id: u64) -> Result<Option<Value>> {
        let job = self
            .job
            .as_ref()
            .filter(|job| job.ticket.id == id)
            .ok_or(Failure::Cancelled)?;
        if job.ticket.cancelled.load(Ordering::Acquire) {
            return Err(Failure::Cancelled);
        }
        if job.outcome.is_none() {
            job.ticket.check()?;
            return Ok(None);
        }
        self.job
            .take()
            .and_then(|job| job.outcome)
            .ok_or(Failure::Unavailable)?
            .map(Some)
    }

    fn cancel(&mut self, id: u64) {
        if let Some(job) = self.job.as_ref().filter(|job| job.ticket.id == id) {
            job.ticket.cancelled.store(true, Ordering::Release);
            if job.outcome.is_some() {
                self.job = None;
            }
        }
    }
}

#[cfg(windows)]
type Reply = unsafe extern "C" fn(slot: *mut c_void, data: *const u8, size: usize);

#[cfg(windows)]
fn with_request(
    data: *const u8,
    length: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
    run: impl FnOnce(&[u8]) -> Result<Value>,
) {
    let Some(reply) = callback else { return };
    let outcome = if length == 0 || length > MAX_REQUEST || data.is_null() {
        Err(Failure::InvalidRequest)
    } else {
        // The Sunbird ABI borrows this buffer only for the duration of this call.
        let bytes = unsafe { std::slice::from_raw_parts(data, length) };
        run(bytes)
    };
    let value = outcome.unwrap_or_else(|error| json!({ "error": error }));
    if let Ok(bytes) = serde_json::to_vec(&value) {
        // Sunbird copies the returned bytes synchronously.
        unsafe { reply(slot, bytes.as_ptr(), bytes.len()) };
    }
}

#[cfg(windows)]
fn read_id(bytes: &[u8]) -> Result<u64> {
    let id = std::str::from_utf8(bytes)
        .ok()
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|id| id.to_string().as_bytes() == bytes);
    id.ok_or(Failure::InvalidRequest)
}

#[cfg(windows)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sunbird_native_init(api: *const u32) -> i32 {
    if api.is_null() || unsafe { *api } != 1 {
        return 1;
    }
    match STATE.lock() {
        Ok(mut state) => {
            state.invalidate(true);
            0
        }
        Err(_) => 1,
    }
}

#[cfg(windows)]
#[unsafe(no_mangle)]
pub extern "C" fn sunbird_native_unload() {
    if let Ok(mut state) = STATE.lock() {
        state.invalidate(false);
    }
}

#[cfg(windows)]
#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_media_enqueue(
    data: *const u8,
    length: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
) {
    with_request(data, length, callback, slot, |bytes| {
        let request = read_request(bytes)?;
        let ticket = STATE.lock().map_err(|_| Failure::Unavailable)?.enqueue()?;
        let id = ticket.id;
        let worker = std::thread::Builder::new()
            .name("midnightcord-media".to_string())
            .spawn(move || {
                let outcome = transport::perform(&ticket, request);
                if let Ok(mut state) = STATE.lock() {
                    state.complete(id, outcome);
                }
            });
        if worker.is_err() {
            let mut state = STATE.lock().map_err(|_| Failure::Unavailable)?;
            state.complete(id, Err(Failure::Unavailable));
            state.cancel(id);
            return Err(Failure::Unavailable);
        }
        Ok(json!({ "id": id.to_string() }))
    });
}

#[cfg(windows)]
#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_media_poll(
    data: *const u8,
    length: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
) {
    with_request(data, length, callback, slot, |bytes| {
        let id = read_id(bytes)?;
        let result = STATE.lock().map_err(|_| Failure::Unavailable)?.poll(id)?;
        Ok(match result {
            Some(value) => json!({ "value": value }),
            None => json!({ "pending": true }),
        })
    });
}

#[cfg(windows)]
#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_media_cancel(
    data: *const u8,
    length: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
) {
    with_request(data, length, callback, slot, |bytes| {
        let id = read_id(bytes)?;
        STATE.lock().map_err(|_| Failure::Unavailable)?.cancel(id);
        Ok(json!({ "cancelled": true }))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_source_paths_and_malformed_commands() {
        for bytes in [
            br#"{"kind":"snapshot","source":"C:\\Private\\x.exe"}"#.as_slice(),
            br#"{"kind":"snapshot","source":" "}"#,
            br#"{"kind":"control","source":"Spotify.exe","revision":"123","action":"play"}"#,
            br#"{"kind":"control","source":"Spotify.exe","revision":"0123456789abcdef","action":"record"}"#,
            br#"{"kind":"sources","url":"https://example.test"}"#,
        ] {
            assert_eq!(read_request(bytes).unwrap_err(), Failure::InvalidRequest);
        }
        let request = read_request(br#"{"kind":"control","source":"Spotify.exe","revision":"0123456789abcdef","action":"previousOrRestart"}"#).unwrap();
        assert!(matches!(request, Request::Control { action: Action::PreviousOrRestart, .. }));
    }

    #[test]
    fn accepts_only_bounded_integer_positions_for_an_exact_revision() {
        for bytes in [
            br#"{"kind":"seek","source":"Spotify.exe","revision":"123","positionMs":15000}"#.as_slice(),
            br#"{"kind":"seek","source":"Spotify.exe","revision":"0123456789abcdef"}"#,
            br#"{"kind":"seek","source":"Spotify.exe","revision":"0123456789abcdef","positionMs":86400001}"#,
            br#"{"kind":"seek","source":"Spotify.exe","revision":"0123456789abcdef","positionMs":1.5}"#,
            br#"{"kind":"seek","source":"Spotify.exe","revision":"0123456789abcdef","positionMs":-1}"#,
        ] {
            assert_eq!(read_request(bytes).unwrap_err(), Failure::InvalidRequest);
        }
        let value = read_request(br#"{"kind":"seek","source":"Spotify.exe","revision":"0123456789abcdef","positionMs":15000}"#).unwrap();
        assert!(matches!(value, Request::Seek { position_ms: 15_000, .. }));
    }

    #[test]
    fn serves_each_outcome_once_and_never_uses_an_old_ticket() {
        let mut state = State { enabled: true, next: 0, job: None };
        let first = state.enqueue().unwrap().id;
        assert!(matches!(state.enqueue(), Err(Failure::Busy)));
        assert_eq!(state.poll(first), Ok(None));
        state.complete(first, Ok(json!({"sources":["Spotify.exe"]})));
        assert_eq!(state.poll(first), Ok(Some(json!({"sources":["Spotify.exe"]}))));
        assert_eq!(state.poll(first), Err(Failure::Cancelled));
        let next = state.enqueue().unwrap().id;
        state.complete(first, Ok(json!({})));
        assert_ne!(first, next);
        assert_eq!(state.poll(next), Ok(None));
    }

    #[test]
    fn unloading_cancels_the_worker_and_rejects_late_replies() {
        let mut state = State { enabled: true, next: 0, job: None };
        let first = state.enqueue().unwrap();
        state.invalidate(false);
        assert_eq!(first.check(), Err(Failure::Cancelled));
        assert!(matches!(state.enqueue(), Err(Failure::Disabled)));
        state.invalidate(true);
        assert!(matches!(state.enqueue(), Err(Failure::Busy)));
        state.complete(first.id, Ok(json!({"sources":["Spotify.exe"]})));
        assert_eq!(state.poll(first.id), Err(Failure::Cancelled));
        assert!(state.enqueue().is_ok());
    }
}
