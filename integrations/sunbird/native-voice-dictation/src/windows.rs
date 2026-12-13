/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::{dictation::language, lifecycle::{Lease, parse_id}, speech::transcribe};
use std::{
    ffi::c_void,
    sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}},
    thread::{self, JoinHandle},
    time::Instant,
};

type Reply = unsafe extern "C" fn(slot: *mut c_void, data: *const u8, size: usize);

struct Job {
    lease: Lease,
    discard: AtomicBool,
    result: Mutex<Option<String>>,
}

impl Job {
    fn new(id: u64) -> Self {
        Self { lease: Lease::new(id, Instant::now()), discard: AtomicBool::new(false), result: Mutex::new(None) }
    }

    fn finish(&self, output: String) {
        if let Ok(mut result) = self.result.lock() && !self.discard.load(Ordering::Acquire) {
            *result = Some(output);
        }
        self.lease.finish();
    }

    fn cancel(&self) {
        self.discard.store(true, Ordering::Release);
        self.lease.stop();
        if let Ok(mut result) = self.result.lock() { result.take(); }
    }

    fn poll(&self) -> String {
        let Ok(mut result) = self.result.lock() else { return "unavailable".to_owned(); };
        if self.discard.load(Ordering::Acquire) { return "cancelled".to_owned(); }
        if let Some(message) = result.take() {
            return message;
        }
        self.lease.phase().text().to_owned()
    }
}

struct Session {
    job: Arc<Job>,
    worker: JoinHandle<()>,
}

struct State {
    enabled: bool,
    sequence: u64,
    session: Option<Session>,
}

static STATE: Mutex<State> = Mutex::new(State { enabled: false, sequence: 0, session: None });

fn start(locale: Option<u16>) -> String {
    let Ok(mut state) = STATE.lock() else { return "unavailable".to_owned(); };
    if !state.enabled { return "unavailable".to_owned(); }
    if state.session.as_ref().is_some_and(|session| !session.worker.is_finished()) { return "busy".to_owned(); }
    let Some(id) = state.sequence.checked_add(1) else { return "unavailable".to_owned(); };
    state.sequence = id;
    let job = Arc::new(Job::new(id));
    let task = Arc::clone(&job);
    let worker = thread::Builder::new().name("midnightcord-voice-dictation".to_owned()).spawn(move || {
        let output = match transcribe(locale, &task.lease) {
            Ok(Some(text)) => format!("text:{text}"),
            Ok(None) => "no-speech".to_owned(),
            Err(error) => error.code().to_owned(),
        };
        task.finish(output);
    });
    let Ok(worker) = worker else { return "unavailable".to_owned(); };
    state.session = Some(Session { job, worker });
    id.to_string()
}

#[derive(Clone, Copy)]
enum Action { Poll, Finish, Cancel }

fn session_action(id: u64, action: Action) -> String {
    let Ok(state) = STATE.lock() else { return "unavailable".to_owned(); };
    let Some(session) = state.session.as_ref().filter(|session| session.job.lease.id == id) else {
        return "missing".to_owned();
    };
    match action {
        Action::Poll => session.job.poll(),
        Action::Finish => {
            session.job.lease.stop();
            "finishing".to_owned()
        }
        Action::Cancel => {
            session.job.cancel();
            "cancelled".to_owned()
        }
    }
}

fn set_enabled(enabled: bool) -> bool {
    let Ok(mut state) = STATE.lock() else { return false; };
    if let Some(session) = &state.session { session.job.cancel(); }
    state.enabled = enabled;
    true
}

unsafe fn input<T>(data: *const u8, length: usize, decode: impl FnOnce(&[u8]) -> T) -> Option<T> {
    if data.is_null() || length == 0 || length > 20 { return None; }
    // The bridge lends the input for this call and no borrow leaves the decoder.
    Some(decode(unsafe { std::slice::from_raw_parts(data, length) }))
}

fn reply(callback: Option<Reply>, slot: *mut c_void, response: &str) {
    if let Some(reply) = callback {
        // The bridge copies these bytes before returning.
        unsafe { reply(slot, response.as_ptr(), response.len()); }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sunbird_native_init(api: *const u32) -> i32 {
    if api.is_null() || unsafe { *api } != 1 { return 1; }
    if set_enabled(true) { 0 } else { 1 }
}

#[unsafe(no_mangle)]
pub extern "C" fn sunbird_native_unload() {
    // The Sunbird loader keeps this DLL mapped while an existing worker releases SAPI.
    set_enabled(false);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_dictation_start(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    if callback.is_none() { return; }
    let Some(locale) = (unsafe { input(data, size, language) }).flatten() else { return reply(callback, slot, "invalid"); };
    reply(callback, slot, &start(locale));
}

unsafe fn command(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void, action: Action) {
    if callback.is_none() { return; }
    let Some(id) = (unsafe { input(data, size, parse_id) }).flatten() else { return reply(callback, slot, "invalid"); };
    reply(callback, slot, &session_action(id, action));
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_dictation_poll(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    unsafe { command(data, size, callback, slot, Action::Poll); }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_dictation_finish(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    unsafe { command(data, size, callback, slot, Action::Finish); }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_dictation_cancel(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    unsafe { command(data, size, callback, slot, Action::Cancel); }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn final_text_is_returned_once_and_cancel_discards_it() {
        let job = Job::new(1);
        assert_eq!(job.lease.phase().text(), "starting");
        job.finish("text:Bonjour".to_owned());
        assert_eq!(job.poll(), "text:Bonjour");
        assert_eq!(job.poll(), "stopped");
        let other = Job::new(2);
        other.cancel();
        other.finish("text:ne doit pas être retourné".to_owned());
        assert_eq!(other.poll(), "cancelled");
    }
}
