/*
 * Uses Windows Speech API with one local voice and a bounded plain-text surface.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use crate::phrase::{MAX_INPUT, Phrase, installed_voice_key};
use serde::Serialize;
use std::{borrow::Cow, ffi::c_void, ptr, sync::Mutex};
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
static SPEAKER: Mutex<Option<Speaker>> = Mutex::new(None);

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
        // Neither waits for audio completion nor runs a Rust thread after unloading.
        let purged = self.voice(table).and_then(|voice| {
            let speaker = com(voice.cast::<ISpVoice>())?;
            com(unsafe { speaker.Speak(PCWSTR::null(), STOP, None) })
        });
        com(unsafe { table.RevokeInterfaceFromGlobal(self.cookie) })?;
        purged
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

fn speak(phrase: Phrase) -> ApiResult<()> {
    let _apartment = Apartment::enter()?;
    let table = interface_table()?;
    let mut speaker = SPEAKER.lock().map_err(|_| "unavailable")?;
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

fn stop() -> ApiResult<()> {
    let mut speaker = SPEAKER.lock().map_err(|_| "unavailable")?;
    if speaker.is_none() {
        return Ok(());
    }
    let _apartment = Apartment::enter()?;
    let table = interface_table()?;
    let result = speaker.as_ref().map_or(Ok(()), |speaker| speaker.stop(&table));
    *speaker = None;
    result
}

fn reply(callback: Option<Reply>, slot: *mut c_void, run: impl FnOnce() -> Response) {
    let Some(reply) = callback else { return };
    let result = run();
    // The host copies the response only during this callback.
    unsafe { reply(slot, result.as_ptr(), result.len()) };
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
    let _ = stop();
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
    reply(callback, slot, || {
        if data.is_null() || !(1..=MAX_INPUT).contains(&size) {
            return "invalid".into();
        }
        // The Sunbird owner keeps the argument alive until the synchronous return.
        let bytes = unsafe { std::slice::from_raw_parts(data, size) };
        let Some(phrase) = Phrase::parse(bytes) else { return "invalid".into() };
        if phrase.volume == 0 {
            return "silent".into();
        }
        speak(phrase).map_or_else(Cow::Borrowed, |()| "spoken".into())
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
        stop().map_or_else(Cow::Borrowed, |()| "stopped".into())
    });
}
