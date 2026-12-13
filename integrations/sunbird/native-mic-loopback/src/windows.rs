/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::{audio_buffer::AudioBuffer, lifecycle::{Lease, parse_id}};
use cpal::{
    Device, FromSample, Sample, SampleFormat, SampleRate, SizedSample, Stream, StreamConfig,
    SupportedStreamConfig, SupportedStreamConfigRange,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use std::{
    ffi::c_void,
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const START: &[u8] = b"listen";
const WORKER_INTERVAL: Duration = Duration::from_millis(12);
type Reply = unsafe extern "C" fn(slot: *mut c_void, data: *const u8, size: usize);
type Buffer = Arc<Mutex<AudioBuffer>>;

struct Test {
    lease: Arc<Lease>,
    worker: JoinHandle<()>,
}

struct State {
    enabled: bool,
    sequence: u64,
    session: Option<Test>,
}

static STATE: Mutex<State> = Mutex::new(State { enabled: false, sequence: 0, session: None });

fn supported(format: SampleFormat, channels: u16) -> bool {
    (1..=16).contains(&channels) && matches!(format, SampleFormat::F32 | SampleFormat::I16 | SampleFormat::I32 | SampleFormat::U16)
}

fn at_rate(configurations: &[SupportedStreamConfigRange], rate: SampleRate) -> Option<SupportedStreamConfig> {
    configurations.iter().copied().find_map(|config| {
        supported(config.sample_format(), config.channels()).then(|| config.try_with_sample_rate(rate)).flatten()
    })
}

fn stream_pair(capture: &Device, playback: &Device) -> Option<(SupportedStreamConfig, SupportedStreamConfig)> {
    let input_default = capture.default_input_config().ok();
    let output_default = playback.default_output_config().ok();
    if let (Some(input), Some(output)) = (&input_default, &output_default)
        && input.sample_rate() == output.sample_rate()
        && (8_000..=192_000).contains(&input.sample_rate().0)
        && supported(input.sample_format(), input.channels())
        && supported(output.sample_format(), output.channels())
    {
        return Some((input.clone(), output.clone()));
    }

    let input = capture.supported_input_configs().ok()?.collect::<Vec<_>>();
    let output = playback.supported_output_configs().ok()?.collect::<Vec<_>>();
    output_default.into_iter().chain(input_default).map(|config| config.sample_rate())
        .chain([48_000, 44_100, 96_000, 32_000, 24_000, 16_000].map(SampleRate))
        .filter(|rate| (8_000..=192_000).contains(&rate.0))
        .find_map(|rate| Some((at_rate(&input, rate)?, at_rate(&output, rate)?)))
}

fn capture_input<T>(device: &Device, config: &StreamConfig, lease: Arc<Lease>, buffer: Buffer) -> Option<Stream>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels);
    let errors = Arc::clone(&lease);
    device.build_input_stream(config, move |data: &[T], _| {
        if !lease.can_play(Instant::now()) { return; }
        let Ok(mut buffer) = buffer.try_lock() else { return; };
        let signal = data.chunks_exact(channels).map(|frame| {
            frame.iter().map(|sample| {
                let value = f32::from_sample(*sample);
                if value.is_finite() { value.clamp(-1.0, 1.0) } else { 0.0 }
            }).sum::<f32>() / channels as f32
        });
        buffer.push(signal);
    }, move |_| errors.failed(), None).ok()
}

fn play_output<T>(device: &Device, config: &StreamConfig, lease: Arc<Lease>, buffer: Buffer) -> Option<Stream>
where
    T: SizedSample + FromSample<f32>,
{
    let channels = usize::from(config.channels);
    let errors = Arc::clone(&lease);
    device.build_output_stream(config, move |data: &mut [T], _| {
        data.fill(T::EQUILIBRIUM);
        if !lease.can_play(Instant::now()) { return; }
        let Ok(mut buffer) = buffer.try_lock() else { return; };
        for frame in data.chunks_exact_mut(channels) { frame.fill(T::from_sample(buffer.next())); }
    }, move |_| errors.failed(), None).ok()
}

fn run_test(lease: &Arc<Lease>) -> Option<()> {
    if !lease.can_start(Instant::now()) { return Some(()); }
    let host = cpal::default_host();
    let capture = host.default_input_device()?;
    let playback = host.default_output_device()?;
    let (input_config, output_config) = stream_pair(&capture, &playback)?;
    let buffer = Arc::new(Mutex::new(AudioBuffer::new(output_config.sample_rate().0)));
    let input_format = input_config.sample_format();
    let output_format = output_config.sample_format();
    let input_config = input_config.into();
    let output_config = output_config.into();
    if !lease.can_start(Instant::now()) { return Some(()); }
    let output = match output_format {
        SampleFormat::F32 => play_output::<f32>(&playback, &output_config, Arc::clone(lease), Arc::clone(&buffer)),
        SampleFormat::I16 => play_output::<i16>(&playback, &output_config, Arc::clone(lease), Arc::clone(&buffer)),
        SampleFormat::I32 => play_output::<i32>(&playback, &output_config, Arc::clone(lease), Arc::clone(&buffer)),
        SampleFormat::U16 => play_output::<u16>(&playback, &output_config, Arc::clone(lease), Arc::clone(&buffer)),
        _ => None,
    }?;
    output.play().ok()?;
    if !lease.can_start(Instant::now()) { return Some(()); }
    let input = match input_format {
        SampleFormat::F32 => capture_input::<f32>(&capture, &input_config, Arc::clone(lease), buffer),
        SampleFormat::I16 => capture_input::<i16>(&capture, &input_config, Arc::clone(lease), buffer),
        SampleFormat::I32 => capture_input::<i32>(&capture, &input_config, Arc::clone(lease), buffer),
        SampleFormat::U16 => capture_input::<u16>(&capture, &input_config, Arc::clone(lease), buffer),
        _ => None,
    }?;
    if !lease.can_start(Instant::now()) { return Some(()); }
    input.play().ok()?;
    if lease.started(Instant::now()) {
        while lease.can_play(Instant::now()) { thread::sleep(WORKER_INTERVAL); }
    }
    Some(())
}

fn started_response() -> String {
    let Ok(mut state) = STATE.lock() else { return "failed".to_owned(); };
    if !state.enabled { return "failed".to_owned(); }
    if state.session.as_ref().is_some_and(|session| !session.worker.is_finished()) { return "busy".to_owned(); }
    let Some(id) = state.sequence.checked_add(1) else { return "failed".to_owned(); };
    state.sequence = id;
    let lease = Arc::new(Lease::new(id, Instant::now()));
    let task_lease = Arc::clone(&lease);
    let worker = thread::Builder::new().name("midnightcord-mic-loopback".to_owned()).spawn(move || {
        if run_test(&task_lease).is_none() { task_lease.failed(); }
        task_lease.finish();
    });
    let Ok(worker) = worker else { return "failed".to_owned(); };
    state.session = Some(Test { lease, worker });
    id.to_string()
}

fn send_reply(callback: Option<Reply>, slot: *mut c_void, response: &str) {
    if let Some(reply) = callback {
        // Sunbird copies the returned byte slice during this call.
        unsafe { reply(slot, response.as_ptr(), response.len()); }
    }
}

unsafe fn argument<T>(data: *const u8, length: usize, decode: impl FnOnce(&[u8]) -> T) -> Option<T> {
    if data.is_null() || length == 0 || length > 20 { return None; }
    // The export caller provides a readable buffer for the duration of this call.
    Some(decode(unsafe { std::slice::from_raw_parts(data, length) }))
}

fn set_enabled(enabled: bool) -> bool {
    let Ok(mut state) = STATE.lock() else { return false; };
    if let Some(session) = &state.session { session.lease.stop(); }
    state.enabled = enabled;
    true
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sunbird_native_init(api: *const u32) -> i32 {
    if api.is_null() || unsafe { *api } != 1 { return 1; }
    if set_enabled(true) { 0 } else { 1 }
}

#[unsafe(no_mangle)]
pub extern "C" fn sunbird_native_unload() {
    // Sunbird keeps native libraries mapped across reloads. Revoking the lease silences
    // callbacks immediately, while the worker releases the driver outside the loader.
    set_enabled(false);
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_mic_loopback_start(data: *const u8, length: usize, callback: Option<Reply>, slot: *mut c_void) {
    if callback.is_none() { return; }
    if unsafe { argument(data, length, |input| input == START) } != Some(true) {
        return send_reply(callback, slot, "invalid");
    }
    send_reply(callback, slot, &started_response());
}

unsafe fn session_response(data: *const u8, length: usize, stop: bool) -> &'static str {
    let Some(id) = (unsafe { argument(data, length, parse_id) }).flatten() else { return "invalid"; };
    let Ok(state) = STATE.lock() else { return "failed"; };
    let Some(session) = state.session.as_ref().filter(|session| session.lease.id == id) else { return "missing"; };
    if stop { session.lease.stop(); }
    session.lease.phase().text()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_mic_loopback_status(data: *const u8, length: usize, callback: Option<Reply>, slot: *mut c_void) {
    send_reply(callback, slot, unsafe { session_response(data, length, false) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn midnightcord_mic_loopback_stop(data: *const u8, length: usize, callback: Option<Reply>, slot: *mut c_void) {
    send_reply(callback, slot, unsafe { session_response(data, length, true) });
}
