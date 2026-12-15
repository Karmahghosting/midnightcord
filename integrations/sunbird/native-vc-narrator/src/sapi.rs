/*
 * Uses Windows Speech API with one local voice and a bounded plain-text surface.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use crate::{
    lease::{Lease, Mode, Owner, parse_ticket},
    phrase::{MAX_INPUT, Phrase, installed_voice_key},
};
use serde::Serialize;
use std::{borrow::Cow, ffi::c_void, ptr, sync::Mutex, time::Instant};
use windows::{
    Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        Media::Speech::{
            ISpVoice, ISpeechObjectToken, ISpeechVoice, SPF_ASYNC, SPF_IS_NOT_XML, SPF_PURGEBEFORESPEAK,
            SVSFIsNotXML, SVSFlagsAsync, SpVoice, SpeechVoiceSpeakFlags,
        },
        System::Com::{
            CLSCTX_INPROC_SERVER, CO_MTA_USAGE_COOKIE, COINIT_MULTITHREADED, CoCreateInstance,
            CoDecrementMTAUsage, CoIncrementMTAUsage, CoInitializeEx, CoUninitialize,
            IGlobalInterfaceTable,
        },
    },
    core::{BSTR, GUID, Interface, PCWSTR},
};

const GLOBAL_INTERFACE_TABLE: GUID = GUID::from_u128(0x00000323_0000_0000_c000_000000000046);
const ASYNC_PLAIN_TEXT: SpeechVoiceSpeakFlags = SpeechVoiceSpeakFlags(SVSFlagsAsync.0 | SVSFIsNotXML.0);
const STOP: u32 = (SPF_ASYNC.0 | SPF_IS_NOT_XML.0 | SPF_PURGEBEFORESPEAK.0) as u32;
const MAX_VOICES: i32 = 48;
type ApiResult<T> = Result<T, &'static str>;
type Reply = unsafe extern "C" fn(slot: *mut c_void, bytes: *const u8, size: usize);
type Response = Cow<'static, str>;
struct Narrator {
    lease: Lease,
    speaker: Option<Speaker>,
}

static NARRATOR: Mutex<Narrator> = Mutex::new(Narrator { lease: Lease::new(), speaker: None });

fn com<T>(result: windows::core::Result<T>) -> ApiResult<T> {
    result.map_err(|_| "unavailable")
}

struct Apartment(bool);

impl Apartment {
    fn enter() -> ApiResult<Self> {
        let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if result == RPC_E_CHANGED_MODE {
            // The caller already belongs to an apartment. GIT provides its own proxy there.
            Ok(Self(false))
        } else {
            com(result.ok())?;
            Ok(Self(true))
        }
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

struct Mta(usize);

impl Mta {
    fn keep_alive() -> ApiResult<Self> {
        // Keep a newly initialized MTA alive between the individual Sunbird callbacks.
        let cookie = com(unsafe { CoIncrementMTAUsage() })?;
        Ok(Self(cookie.0.addr()))
    }
}

impl Drop for Mta {
    fn drop(&mut self) {
        let cookie = CO_MTA_USAGE_COOKIE(ptr::without_provenance_mut(self.0));
        let _ = unsafe { CoDecrementMTAUsage(cookie) };
    }
}

struct Speaker {
    cookie: u32,
    _mta: Mta,
    selected: Option<String>,
}

fn interface_table() -> ApiResult<IGlobalInterfaceTable> {
    com(unsafe { CoCreateInstance(&GLOBAL_INTERFACE_TABLE, None, CLSCTX_INPROC_SERVER) })
}

impl Speaker {
    fn voice(&self, table: &IGlobalInterfaceTable) -> ApiResult<ISpeechVoice> {
        let mut voice = ptr::null_mut();
        com(unsafe { table.GetInterfaceFromGlobal(self.cookie, &ISpeechVoice::IID, &mut voice) })?;
        if voice.is_null() {
            return Err("unavailable");
        }
        // The global table returned the requested interface with its reference acquired.
        Ok(unsafe { ISpeechVoice::from_raw(voice) })
    }

    fn register(table: &IGlobalInterfaceTable) -> ApiResult<Self> {
        let mta = Mta::keep_alive()?;
        let voice: ISpeechVoice = com(unsafe { CoCreateInstance(&SpVoice, None, CLSCTX_INPROC_SERVER) })?;
        let cookie = com(unsafe { table.RegisterInterfaceInGlobal(&voice, &ISpeechVoice::IID) })?;
        Ok(Self { cookie, _mta: mta, selected: None })
    }

    fn stop(&self, table: &IGlobalInterfaceTable) -> ApiResult<()> {
        let speaker = com(self.voice(table)?.cast::<ISpVoice>())?;
        // Keep ownership if Windows cannot purge the previous audio.
        com(unsafe { speaker.Speak(PCWSTR::null(), STOP, None) })?;
        com(unsafe { table.RevokeInterfaceFromGlobal(self.cookie) })
    }

    fn finished(&self) -> ApiResult<bool> {
        let _apartment = Apartment::enter()?;
        let table = interface_table()?;
        self.voice(&table).and_then(|voice| com(unsafe { voice.WaitUntilDone(0) }))
            .map(|complete| complete.0 != 0)
    }
}

#[derive(Serialize)]
struct VoiceInfo {
    key: String,
    label: String,
}

struct InstalledVoice {
    info: VoiceInfo,
    token: ISpeechObjectToken,
}

fn key_of(token: &ISpeechObjectToken) -> Option<String> {
    let path = unsafe { token.Id() }.ok()?.to_string();
    installed_voice_key(&path)
}

fn installed(voice: &ISpeechVoice) -> ApiResult<Vec<InstalledVoice>> {
    let tokens = com(unsafe { voice.GetVoices(&BSTR::from("Vendor=Microsoft"), &BSTR::new()) })?;
    let count = com(unsafe { tokens.Count() })?.clamp(0, MAX_VOICES);
    let mut list: Vec<InstalledVoice> = Vec::new();
    for index in 0..count {
        let Some(token) = (unsafe { tokens.Item(index) }).ok() else { continue };
        let Some(key) = key_of(&token) else { continue };
        let Some(description) = (unsafe { token.GetDescription(0) }).ok() else { continue };
        let label: String = description.to_string().chars().filter(|c| {
            c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '(' | ')' | '\'' | '’')
        }).take(100).collect();
        if !label.trim().is_empty() && list.iter().all(|entry| entry.info.key != key) {
            list.push(InstalledVoice { info: VoiceInfo { key, label }, token });
        }
    }
    Ok(list)
}

fn list_voices() -> ApiResult<String> {
    let _apartment = Apartment::enter()?;
    // Listing creates a temporary COM object and never starts playback.
    let voice: ISpeechVoice = com(unsafe { CoCreateInstance(&SpVoice, None, CLSCTX_INPROC_SERVER) })?;
    let list: Vec<_> = installed(&voice)?.into_iter().map(|voice| voice.info).collect();
    serde_json::to_string(&list).map_err(|_| "unavailable")
}

fn speak(speaker: &mut Option<Speaker>, phrase: Phrase) -> ApiResult<()> {
    let _apartment = Apartment::enter()?;
    let table = interface_table()?;
    let speaker = match speaker.as_mut() {
        Some(speaker) => speaker,
        None => speaker.insert(Speaker::register(&table)?),
    };
    let voice = speaker.voice(&table)?;
    // Zero timeout checks status without blocking or growing SAPI's audio queue.
    if com(unsafe { voice.WaitUntilDone(0) })?.0 == 0 {
        return Err("busy");
    }
    if speaker.selected.as_deref() != Some(&phrase.voice) {
        let mut voices = installed(&voice)?;
        let current = com(unsafe { voice.Voice() }).ok().and_then(|token| key_of(&token));
        let selected = if phrase.voice == "default" {
            current.and_then(|key| voices.iter().position(|candidate| candidate.info.key == key)).unwrap_or(0)
        } else {
            voices.iter().position(|candidate| candidate.info.key == phrase.voice).ok_or("voice_unavailable")?
        };
        if voices.is_empty() {
            return Err("voice_unavailable");
        }
        com(unsafe { voice.putref_Voice(&voices.swap_remove(selected).token) })?;
        speaker.selected = Some(phrase.voice);
    }
    com(unsafe { voice.SetRate(phrase.rate) })?;
    com(unsafe { voice.SetVolume(i32::from(phrase.volume)) })?;
    com(unsafe { voice.Speak(&BSTR::from(phrase.text), ASYNC_PLAIN_TEXT) })?;
    Ok(())
}

impl Narrator {
    fn purge(&mut self) -> ApiResult<()> {
        if let Some(speaker) = &self.speaker {
            let _apartment = Apartment::enter()?;
            speaker.stop(&interface_table()?)?;
            self.speaker = None;
        }
        Ok(())
    }

    fn reap(&mut self, now: Instant) -> ApiResult<()> {
        if self.lease.expired(now) {
            self.purge()?;
            self.lease.forget();
        } else if self.lease.played_preview() && self.speaker.as_ref().is_none_or(|speaker| speaker.finished() == Ok(true)) {
            self.lease.forget();
        }
        Ok(())
    }

    fn speak(&mut self, owner: Owner, phrase: Phrase, now: Instant) -> ApiResult<&'static str> {
        if !self.lease.touch(owner, now) { return Err("stale"); }
        if phrase.volume == 0 { return Ok("silent"); }
        speak(&mut self.speaker, phrase)?;
        self.lease.spoke();
        Ok("spoken")
    }

    fn stop(&mut self, owner: Owner, release: bool) -> ApiResult<()> {
        if !self.lease.owns(owner) { return Err("stale"); }
        self.purge()?;
        if release { self.lease.forget(); }
        Ok(())
    }
}

fn reply(callback: Option<Reply>, slot: *mut c_void, run: impl FnOnce() -> Response) {
    let Some(reply) = callback else { return };
    let result = run();
    // The host copies the response only during this callback.
    unsafe { reply(slot, result.as_ptr(), result.len()) };
}

fn input(
    data: *const u8, size: usize, maximum: usize, callback: Option<Reply>, slot: *mut c_void,
    run: impl FnOnce(&[u8]) -> Response,
) {
    reply(callback, slot, || {
        if data.is_null() || !(1..=maximum).contains(&size) { return "invalid".into(); }
        // SAFETY: The documented host ABI borrows exactly these bytes until the callback returns.
        run(unsafe { std::slice::from_raw_parts(data, size) })
    });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sunbird_native_init(api: *const u32) -> i32 {
    if api.is_null() || unsafe { *api } != 1 {
        return 1;
    }
    i32::from(!NARRATOR.lock().is_ok_and(|mut state| state.lease.loaded()))
}

#[unsafe(no_mangle)]
pub extern "C" fn sunbird_native_unload() {
    if let Ok(mut state) = NARRATOR.lock() {
        // Sunbird first runs the departing plugin's JS cleanup. This ABI callback
        // has no owning plugin ID and the same SHA shares one mapped image.
        if state.lease.unloaded_last() && state.purge().is_ok() { state.lease.forget(); }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_narrator_voices(
    _data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void,
) {
    reply(callback, slot, || {
        if size != 0 {
            return "invalid".into();
        }
        list_voices().map_or_else(Cow::Borrowed, Cow::Owned)
    });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_narrator_speak(
    data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void,
) {
    input(data, size, MAX_INPUT, callback, slot, |bytes| {
        let Some(phrase) = Phrase::parse(bytes) else { return "invalid".into() };
        if phrase.volume == 0 {
            return "silent".into();
        }
        let result = (|| {
            let now = Instant::now();
            let mut state = NARRATOR.lock().map_err(|_| "unavailable")?;
            state.reap(now)?;
            if !state.lease.owns(Owner::Legacy) { state.lease.claim(Mode::Legacy, now)?; }
            state.speak(Owner::Legacy, phrase, now)
        })();
        result.unwrap_or_else(|error| error).into()
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_narrator_stop(
    _data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void,
) {
    reply(callback, slot, || {
        if size != 0 {
            return "invalid".into();
        }
        let result = NARRATOR.lock().map_err(|_| "unavailable")
            .and_then(|mut state| state.stop(Owner::Legacy, true));
        match result { Ok(()) | Err("stale") => "stopped".into(), Err(error) => error.into() }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_narrator_claim(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    input(data, size, 11, callback, slot, |bytes| {
        let mode = match bytes {
            b"VN2 call" => Mode::Call,
            b"VN2 preview" => Mode::Preview,
            _ => return "invalid".into(),
        };
        let result = (|| {
            let now = Instant::now();
            let mut state = NARRATOR.lock().map_err(|_| "unavailable")?;
            state.reap(now)?;
            state.lease.claim(mode, now)
        })();
        match result {
            Ok(Owner::Ticket(ticket)) => format!("ready:{:016x}", ticket.get()).into(),
            Ok(Owner::Legacy) => "unavailable".into(),
            Err(error) => error.into(),
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_narrator_speak_owned(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    input(data, size, MAX_INPUT + 17, callback, slot, |bytes| {
        let Some((ticket, phrase)) = bytes.split_at_checked(16) else { return "invalid".into(); };
        let Some(owner) = parse_ticket(ticket) else { return "invalid".into(); };
        let Some(phrase) = phrase.strip_prefix(b"\n").and_then(Phrase::parse) else { return "invalid".into(); };
        NARRATOR.lock().map_err(|_| "unavailable")
            .and_then(|mut state| state.speak(owner, phrase, Instant::now()))
            .unwrap_or_else(|error| error).into()
    });
}

fn stop_owned(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void, release: bool) {
    input(data, size, 16, callback, slot, |bytes| {
        let Some(owner) = parse_ticket(bytes) else { return "invalid".into(); };
        NARRATOR.lock().map_err(|_| "unavailable")
            .and_then(|mut state| state.stop(owner, release))
            .map_or_else(Cow::Borrowed, |()| if release { "released".into() } else { "stopped".into() })
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_narrator_stop_owned(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    stop_owned(data, size, callback, slot, false);
}

#[unsafe(no_mangle)]
pub extern "C" fn midnightcord_narrator_release(data: *const u8, size: usize, callback: Option<Reply>, slot: *mut c_void) {
    stop_owned(data, size, callback, slot, true);
}

#[cfg(test)]
mod tests {
    use super::*;

    type Export = extern "C" fn(*const u8, usize, Option<Reply>, *mut c_void);

    unsafe extern "C" fn receive(slot: *mut c_void, data: *const u8, size: usize) {
        // SAFETY: call owns the result and the export passes a live bounded response.
        unsafe {
            (*slot.cast::<Vec<u8>>()).extend_from_slice(std::slice::from_raw_parts(data, size));
        }
    }

    fn call(export: Export, input: &str) -> String {
        let mut result = Vec::new();
        export(input.as_ptr(), input.len(), Some(receive), (&raw mut result).cast());
        String::from_utf8(result).unwrap()
    }

    #[test]
    fn native_claim_transfer_and_unload_cannot_invalidate_another_live_ticket() {
        let abi = 1u32;
        // SAFETY: The test provides the readable native ABI version header.
        assert_eq!(unsafe { sunbird_native_init(&raw const abi) }, 0);
        assert_eq!(unsafe { sunbird_native_init(&raw const abi) }, 0);
        let initial = call(midnightcord_narrator_claim, "VN2 call");
        let first = initial.strip_prefix("ready:").unwrap();
        assert_eq!(call(midnightcord_narrator_claim, "VN2 call"), "occupied");
        assert_eq!(call(midnightcord_narrator_stop, ""), "stopped");
        assert_eq!(call(midnightcord_narrator_claim, "VN2 preview"), "occupied");
        sunbird_native_unload();
        assert_eq!(call(midnightcord_narrator_claim, "VN2 call"), "occupied");
        assert_eq!(call(midnightcord_narrator_stop_owned, first), "stopped");
        assert_eq!(call(midnightcord_narrator_claim, "VN2 call"), "occupied");
        assert_eq!(call(midnightcord_narrator_release, first), "released");
        let transferred = call(midnightcord_narrator_claim, "VN2 preview");
        let second = transferred.strip_prefix("ready:").unwrap();
        assert_ne!(first, second);
        assert_eq!(call(midnightcord_narrator_stop_owned, first), "stale");
        assert_eq!(call(midnightcord_narrator_release, first), "stale");
        let silent = r#"{"text":"Bonjour","voice":"default","rate":0,"volume":0}"#;
        assert_eq!(call(midnightcord_narrator_speak_owned, &format!("{first}\n{silent}")), "stale");
        assert_eq!(call(midnightcord_narrator_speak_owned, &format!("{second}\n{silent}")), "silent");
        assert_eq!(call(midnightcord_narrator_claim, "VN2 call"), "occupied");
        assert_eq!(call(midnightcord_narrator_release, second), "released");
        {
            // Model a legacy client that has already acquired the speaker,
            // without invoking audio or initializing COM in this test.
            let mut state = NARRATOR.lock().unwrap();
            assert_eq!(state.lease.claim(Mode::Legacy, Instant::now()), Ok(Owner::Legacy));
        }
        assert_eq!(call(midnightcord_narrator_claim, "VN2 call"), "occupied");
        assert_eq!(call(midnightcord_narrator_stop, ""), "stopped");
        let last = call(midnightcord_narrator_claim, "VN2 call");
        assert!(last.starts_with("ready:"));
        sunbird_native_unload();
        assert_eq!(call(midnightcord_narrator_release, last.strip_prefix("ready:").unwrap()), "stale");
        assert_eq!(call(midnightcord_narrator_claim, "VN2 call"), "unavailable");
    }
}
