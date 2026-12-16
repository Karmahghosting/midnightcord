/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{
    ffi::c_void,
    sync::{Arc, Mutex, PoisonError},
};

use super::window::{Control, Phase};
use crate::request::{self, MAX_REQUEST};

pub(super) type Reply = unsafe extern "C" fn(slot: *mut c_void, data: *const u8, size: usize);

struct Session {
    ticket: u64,
    viewer: Arc<Control>,
    current: bool,
}

struct State {
    enabled: bool,
    next_ticket: u64,
    session: Option<Session>,
}

impl State {
    fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        if let Some(session) = &mut self.session {
            session.current = false;
            session.viewer.cancel();
        }
    }

    fn session(&self, ticket: Option<u64>) -> Option<&Session> {
        self.session.as_ref().filter(|session| self.enabled && session.current && Some(session.ticket) == ticket)
    }
}

static STATE: Mutex<State> = Mutex::new(State { enabled: false, next_ticket: 0, session: None });

pub(super) fn valid_ticket(value: &[u8]) -> Option<u64> {
    if value.is_empty() || value.len() > 20 || value[0] == b'0' {
        return None;
    }
    value.iter().try_fold(0u64, |number, byte| {
        byte.is_ascii_digit().then_some(())?;
        number.checked_mul(10)?.checked_add(u64::from(byte - b'0'))
    })
}

pub(super) fn with_request(
    data: *const u8,
    size: usize,
    callback: Option<Reply>,
    slot: *mut c_void,
    max_size: usize,
    run: impl FnOnce(&[u8]) -> String,
) {
    let Some(reply) = callback else { return };
    let answer = if data.is_null() || size == 0 || size > max_size {
        r#"{"error":"invalid-request"}"#.into()
    } else {
        // SAFETY: The documented native.call ABI borrows exactly size bytes for this call.
        run(unsafe { std::slice::from_raw_parts(data, size) })
    };
    // SAFETY: Sunbird copies the returned UTF-8 bytes synchronously.
    unsafe { reply(slot, answer.as_ptr(), answer.len()) };
}

fn set_enabled(enabled: bool) {
    let mut state = STATE.lock().unwrap_or_else(PoisonError::into_inner);
    state.set_enabled(enabled);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sunbird_native_init(api: *const u32) -> i32 {
    // SAFETY: The ABI supplies a pointer to its versioned API header.
    if unsafe { api.as_ref() } != Some(&1) {
        return 1;
    }
    set_enabled(true);
    super::optimizer_abi::set_enabled(true);
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn sunbird_native_unload() {
    set_enabled(false);
    super::optimizer_abi::set_enabled(false);
}

/// Decodes one bounded, versioned raw ZIP member request.
///
/// # Safety
/// The request and callback must follow the documented Sunbird native.call ABI.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_zip_inflate(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    let Some(reply) = callback else { return };
    let mut response = if data.is_null() || size == 0 || size > crate::zip_inflate::MAX_REQUEST {
        None
    } else {
        // SAFETY: Sunbird lends exactly `size` bytes for this call.
        crate::zip_inflate::reply(unsafe { std::slice::from_raw_parts(data, size) })
    };
    if let Some(bytes) = &mut response {
        // SAFETY: Sunbird copies the returned UTF-8 bytes synchronously.
        unsafe { reply(slot, bytes.as_ptr(), bytes.len()) };
        bytes.fill(0);
    } else {
        // SAFETY: The error response is immutable and lives for the whole call.
        unsafe { reply(slot, b"ERR".as_ptr(), 3) };
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_image_open(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    with_request(data, size, callback, slot, MAX_REQUEST, |bytes| {
        let Some(request) = request::parse(bytes) else {
            return r#"{"error":"invalid-image"}"#.into();
        };
        let mut state = STATE.lock().unwrap_or_else(PoisonError::into_inner);
        if !state.enabled {
            return r#"{"error":"unavailable"}"#.into();
        }
        if state.session.as_ref().is_some_and(|session| matches!(session.viewer.phase(), Phase::Opening | Phase::Open)) {
            return r#"{"error":"busy"}"#.into();
        }
        let Some(ticket) = state.next_ticket.checked_add(1) else {
            return r#"{"error":"unavailable"}"#.into();
        };
        let Some(viewer) = Control::spawn(request) else {
            return r#"{"error":"unavailable"}"#.into();
        };
        state.next_ticket = ticket;
        state.session = Some(Session { ticket, viewer, current: true });
        format!(r#"{{"id":"{ticket}"}}"#)
    });
}

fn with_session(bytes: &[u8], run: impl FnOnce(&Session) -> String) -> String {
    let state = STATE.lock().unwrap_or_else(PoisonError::into_inner);
    match state.session(valid_ticket(bytes)) {
        Some(session) => run(session),
        _ => r#"{"error":"unknown-ticket"}"#.into(),
    }
}

fn poll_reply(phase: Phase, lens: Option<(f64, f64)>) -> String {
    let status = match phase {
        Phase::Opening => "opening",
        Phase::Open => "open",
        Phase::Closed => "closed",
        Phase::Failed => "failed",
    };
    match lens {
        Some((zoom, diameter)) => format!(r#"{{"status":"{status}","zoom":{zoom},"diameter":{diameter}}}"#),
        None => format!(r#"{{"status":"{status}"}}"#),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_image_poll(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    with_request(data, size, callback, slot, 20, |bytes| with_session(bytes, |session| {
        let (phase, lens) = session.viewer.snapshot();
        poll_reply(phase, lens)
    }));
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_image_close(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    with_request(data, size, callback, slot, 20, |bytes| with_session(bytes, |session| {
        session.viewer.cancel();
        r#"{"revoked":true}"#.into()
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zip_inflate_abi_answers_once_even_for_an_invalid_request() {
        unsafe extern "C" fn capture(slot: *mut c_void, data: *const u8, size: usize) {
            // SAFETY: The test passes a writable Vec and the ABI borrows its output for this callback.
            let target = unsafe { &mut *slot.cast::<Vec<Vec<u8>>>() };
            target.push(unsafe { std::slice::from_raw_parts(data, size) }.to_vec());
        }
        let encoded = miniz_oxide::deflate::compress_to_vec(b"a", 3);
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        let valid = format!("ZIP1 1\n{}", STANDARD.encode(encoded));
        let mut responses = Vec::<Vec<u8>>::new();
        let slot = (&raw mut responses).cast();
        // SAFETY: The request and callback slot are valid for these synchronous calls.
        unsafe {
            midnightcord_zip_inflate(valid.as_ptr(), valid.len(), Some(capture), slot);
            midnightcord_zip_inflate(std::ptr::null(), 0, Some(capture), slot);
        }
        assert_eq!(responses, vec![b"ZIP1 YQ==".to_vec(), b"ERR".to_vec()]);
    }

    #[test]
    fn rejects_all_ticket_formats_except_canonical_positive_u64() {
        assert_eq!(valid_ticket(b"1"), Some(1));
        assert_eq!(valid_ticket(b"18446744073709551615"), Some(u64::MAX));
        for invalid in [b"".as_slice(), b"0", b"01", b"1\n", b"-1", b"+1", b"18446744073709551616"] {
            assert_eq!(valid_ticket(invalid), None);
        }
    }

    #[test]
    fn reports_numeric_lens_values_on_a_normal_close_when_available() {
        assert_eq!(poll_reply(Phase::Opening, None), r#"{"status":"opening"}"#);
        assert_eq!(poll_reply(Phase::Closed, Some((2.5, 150.0))), r#"{"status":"closed","zoom":2.5,"diameter":150}"#);
        assert_eq!(poll_reply(Phase::Closed, None), r#"{"status":"closed"}"#);
    }

    #[test]
    fn unload_and_reload_never_reauthorize_the_previous_ticket() {
        let mut state = State {
            enabled: true,
            next_ticket: 1,
            session: Some(Session { ticket: 1, viewer: Arc::new(Control::new().unwrap()), current: true }),
        };
        assert!(state.session(Some(1)).is_some());
        assert!(state.session(Some(2)).is_none());
        state.set_enabled(false);
        assert!(state.session(Some(1)).is_none());
        // Retain the old worker until it has observed cancellation, without granting access to it.
        assert!(state.session.is_some());
        state.set_enabled(true);
        assert!(state.session(Some(1)).is_none());
        assert_eq!(state.next_ticket, 1);
    }
}
