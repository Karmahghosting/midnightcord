/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::dictation::{Capture, Transcript, desktop_locale};
use std::{ffi::c_void, ptr, thread, time::{Duration, Instant}};
use windows::{
    Win32::{
        Media::Speech::{
            ISpObjectToken, ISpObjectTokenCategory, ISpRecoContext, ISpRecoGrammar, ISpRecoResult, ISpRecognizer,
            SPAO_NONE, SPCAT_RECOGNIZERS, SPEI_RECOGNITION, SPEI_RESERVED1, SPEI_RESERVED2, SPET_LPARAM_IS_OBJECT, SPET_LPARAM_IS_POINTER,
            SPET_LPARAM_IS_STRING, SPET_LPARAM_IS_TOKEN, SPEVENT, SPLO_STATIC, SPRS_ACTIVE, SPRS_INACTIVE,
            SPRST_ACTIVE, SPRST_INACTIVE, SPRST_INACTIVE_WITH_PURGE, SpInprocRecognizer, SpMMAudioIn,
            SpObjectTokenCategory,
        },
        System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize},
    },
    core::{IUnknown, Interface, PCWSTR, PWSTR, w},
};

const RECOGNITION: u64 = 1u64 << SPEI_RECOGNITION.0;
const RESERVED_INTEREST: u64 = (1u64 << SPEI_RESERVED1.0) | (1u64 << SPEI_RESERVED2.0);
const MAX_TOKENS: usize = 32;

struct Apartment;

impl Apartment {
    fn enter() -> Result<Self, Failure> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok().map_err(|_| Failure::Unavailable)?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) { unsafe { CoUninitialize(); } }
}

#[derive(Clone, Copy)]
pub(crate) enum Failure { NoRecognizer, Unavailable }

impl Failure {
    pub(crate) fn code(self) -> &'static str {
        match self { Self::NoRecognizer => "no-recognizer", Self::Unavailable => "unavailable" }
    }
}

fn checked<T>(call: windows::core::Result<T>) -> Result<T, Failure> {
    call.map_err(|_| Failure::Unavailable)
}

fn take_text(value: PWSTR, max_units: usize) -> Option<String> {
    if value.is_null() { return None; }
    // The COM caller frees this NUL-terminated allocation. Bound reads of phrases and registry IDs.
    unsafe {
        let length = (0..=max_units).find(|index| *value.0.add(*index) == 0);
        let result = length.and_then(|length| String::from_utf16(std::slice::from_raw_parts(value.0, length)).ok());
        CoTaskMemFree(Some(value.0.cast()));
        result
    }
}

fn installed_recognizer(locale: Option<u16>) -> Result<ISpObjectToken, Failure> {
    let category: ISpObjectTokenCategory = checked(unsafe { CoCreateInstance(&SpObjectTokenCategory, None, CLSCTX_INPROC_SERVER) })?;
    checked(unsafe { category.SetId(SPCAT_RECOGNIZERS, false) })?;
    let preferred = if locale.is_none() {
        unsafe { category.GetDefaultTokenId() }.ok().and_then(|value| take_text(value, 256))
    } else { None };
    let tokens = checked(unsafe { category.EnumTokens(w!("Vendor=Microsoft"), PCWSTR::null()) })?;
    let mut fallback = None;
    for _ in 0..MAX_TOKENS {
        let (mut token, mut count) = (None, 0);
        if unsafe { tokens.Next(1, &mut token, Some(&mut count)) }.is_err() || count == 0 { break; }
        let Some(token) = token else { continue; };
        let Some(id) = (unsafe { token.GetId() }).ok().and_then(|id| take_text(id, 256)) else { continue; };
        let Some(known_locale) = desktop_locale(&id) else { continue; };
        if let Some(locale) = locale {
            if known_locale == locale { return Ok(token); }
            continue;
        }
        if preferred.as_deref().is_some_and(|preferred| preferred.eq_ignore_ascii_case(&id)) { return Ok(token); }
        if fallback.is_none() { fallback = Some(token); }
    }
    fallback.ok_or(Failure::NoRecognizer)
}

struct Recognizer {
    grammar: ISpRecoGrammar,
    context: ISpRecoContext,
    recognizer: ISpRecognizer,
}

impl Recognizer {
    fn open(locale: Option<u16>, capture: &Capture) -> Result<Option<Self>, Failure> {
        let token = installed_recognizer(locale)?;
        if !capture.can_start(Instant::now()) { return Ok(None); }
        let recognizer: ISpRecognizer = checked(unsafe { CoCreateInstance(&SpInprocRecognizer, None, CLSCTX_INPROC_SERVER) })?;
        checked(unsafe { recognizer.SetRecoState(SPRST_INACTIVE) })?;
        checked(unsafe { recognizer.SetRecognizer(&token) })?;
        if !capture.can_start(Instant::now()) { return Ok(None); }
        // A newly created multimedia input uses the Windows default wave-in device.
        let input: IUnknown = checked(unsafe { CoCreateInstance(&SpMMAudioIn, None, CLSCTX_INPROC_SERVER) })?;
        if !capture.can_start(Instant::now()) { return Ok(None); }
        checked(unsafe { recognizer.SetInput(&input, true) })?;
        let context = checked(unsafe { recognizer.CreateRecoContext() })?;
        checked(unsafe { context.SetAudioOptions(SPAO_NONE, ptr::null(), ptr::null()) })?;
        let interest = RECOGNITION | RESERVED_INTEREST;
        checked(unsafe { context.SetInterest(interest, interest) })?;
        let grammar = checked(unsafe { context.CreateGrammar(1) })?;
        checked(unsafe { grammar.LoadDictation(PCWSTR::null(), SPLO_STATIC) })?;
        Ok(Some(Self { grammar, context, recognizer }))
    }

    fn collect(&self, transcript: &mut Transcript) -> Result<(), Failure> {
        for _ in 0..16 {
            let (mut event, mut count) = (SPEVENT::default(), 0);
            checked(unsafe { self.context.GetEvents(1, &mut event, &mut count) })?;
            if count == 0 { break; }
            let kind = (event._bitfield as u32 & 0xFFFF) as i32;
            let parameter = (event._bitfield as u32 >> 16) as i32;
            let address = event.lParam.0 as *mut c_void;
            if address.is_null() { continue; }
            // These are the ownership rules for a queued SPEVENT retrieved by GetEvents.
            if parameter == SPET_LPARAM_IS_OBJECT.0 || parameter == SPET_LPARAM_IS_TOKEN.0 {
                let object = unsafe { IUnknown::from_raw(address) };
                if kind == SPEI_RECOGNITION.0 && parameter == SPET_LPARAM_IS_OBJECT.0
                    && let Ok(result) = object.cast::<ISpRecoResult>()
                {
                    let mut text = PWSTR::null();
                    let result = unsafe { result.GetText(0, u32::MAX, true, &mut text, None) };
                    let value = take_text(text, 1800);
                    if result.is_ok() && let Some(value) = value.as_deref() { transcript.append(value); }
                }
            } else if parameter == SPET_LPARAM_IS_POINTER.0 || parameter == SPET_LPARAM_IS_STRING.0 {
                unsafe { CoTaskMemFree(Some(address)); }
            }
        }
        Ok(())
    }
}

impl Drop for Recognizer {
    fn drop(&mut self) {
        unsafe {
            let _ = self.grammar.SetDictationState(SPRS_INACTIVE);
            let _ = self.recognizer.SetRecoState(SPRST_INACTIVE_WITH_PURGE);
        }
    }
}

pub(crate) fn transcribe(locale: Option<u16>, capture: &Capture) -> Result<Option<String>, Failure> {
    if !capture.can_start(Instant::now()) { return Ok(None); }
    let _apartment = Apartment::enter()?;
    let Some(speech) = Recognizer::open(locale, capture)? else { return Ok(None); };
    if !capture.can_start(Instant::now()) { return Ok(None); }
    checked(unsafe { speech.grammar.SetDictationState(SPRS_ACTIVE) })?;
    if !capture.started(Instant::now()) || !capture.can_play(Instant::now()) { return Ok(None); }
    checked(unsafe { speech.recognizer.SetRecoState(SPRST_ACTIVE) })?;
    let mut transcript = Transcript::default();
    while capture.can_play(Instant::now()) {
        speech.collect(&mut transcript)?;
        thread::sleep(Duration::from_millis(32));
    }
    if !capture.allows_result(Instant::now()) { return Ok(None); }
    checked(unsafe { speech.grammar.SetDictationState(SPRS_INACTIVE) })?;
    speech.collect(&mut transcript)?;
    Ok(transcript.finish())
}
