/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::lifecycle::Phase;
use std::{sync::Mutex, time::{Duration, Instant}};

const RECOGNIZERS: &str = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech\\Recognizers\\Tokens\\";
const MAX_TRANSCRIPT: usize = 1800;
const SHORT_LIMIT: Duration = Duration::from_secs(10);
const LONG_LIMIT: Duration = Duration::from_secs(30);
const WATCHDOG: Duration = Duration::from_millis(750);
const RESULT_LIFETIME: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode { Short, Long }

struct CaptureState {
    phase: Phase,
    cancelled: bool,
    renew_by: Option<Instant>,
    result: Option<(String, Option<Instant>)>,
}

pub(crate) struct Capture {
    pub(crate) id: u64,
    mode: Mode,
    deadline: Instant,
    state: Mutex<CaptureState>,
}

impl Capture {
    pub(crate) fn new(id: u64, mode: Mode, at: Instant) -> Self {
        let deadline = at + match mode { Mode::Short => SHORT_LIMIT, Mode::Long => LONG_LIMIT };
        let renew_by = (mode == Mode::Long).then(|| (at + WATCHDOG).min(deadline));
        Self { id, mode, deadline, state: Mutex::new(CaptureState {
            phase: Phase::Starting, cancelled: false, renew_by, result: None,
        }) }
    }

    fn cancel_locked(state: &mut CaptureState) {
        state.cancelled = true;
        if matches!(state.phase, Phase::Starting | Phase::Playing) { state.phase = Phase::Stopping; }
        state.result.take();
    }

    fn authorized(&self, state: &mut CaptureState, at: Instant) -> bool {
        // A permit that already expired is never renewed, even if the worker has not noticed yet.
        if state.phase != Phase::Stopped && state.renew_by.is_some_and(|due| due < self.deadline && at >= due) {
            Self::cancel_locked(state);
        }
        !state.cancelled
    }

    fn running(&self, at: Instant, phase: Phase) -> bool {
        let Ok(mut state) = self.state.lock() else { return false; };
        self.authorized(&mut state, at) && at < self.deadline && state.phase == phase
    }

    pub(crate) fn can_start(&self, at: Instant) -> bool { self.running(at, Phase::Starting) }

    pub(crate) fn can_play(&self, at: Instant) -> bool { self.running(at, Phase::Playing) }

    pub(crate) fn started(&self, at: Instant) -> bool {
        let Ok(mut state) = self.state.lock() else { return false; };
        if !self.authorized(&mut state, at) || at >= self.deadline || state.phase != Phase::Starting { return false; }
        state.phase = Phase::Playing;
        true
    }

    pub(crate) fn cancel(&self) {
        if let Ok(mut state) = self.state.lock() { Self::cancel_locked(&mut state); }
    }

    pub(crate) fn stop(&self, at: Instant) -> bool {
        let Ok(mut state) = self.state.lock() else { return false; };
        if !self.authorized(&mut state, at) { return false; }
        if matches!(state.phase, Phase::Starting | Phase::Playing) { state.phase = Phase::Stopping; }
        true
    }

    pub(crate) fn allows_result(&self, at: Instant) -> bool {
        self.state.lock().is_ok_and(|mut state| self.authorized(&mut state, at))
    }

    pub(crate) fn finish(&self, output: String, at: Instant) {
        let Ok(mut state) = self.state.lock() else { return; };
        if self.authorized(&mut state, at) {
            let until = (self.mode == Mode::Long).then(|| at + RESULT_LIFETIME);
            state.result = Some((output, until));
        }
        state.phase = Phase::Stopped;
    }

    pub(crate) fn keep_result(&self, at: Instant) -> bool {
        let Ok(mut state) = self.state.lock() else { return false; };
        let Some((_, Some(until))) = state.result.as_ref() else { return false; };
        if at < *until { return true; }
        state.result.take();
        false
    }

    pub(crate) fn poll(&self, clock: impl FnOnce() -> Instant) -> String {
        let Ok(mut state) = self.state.lock() else { return "unavailable".to_owned(); };
        let at = clock();
        if !self.authorized(&mut state, at) { return "cancelled".to_owned(); }
        if let Some((output, until)) = state.result.take() && until.is_none_or(|until| at < until) {
            return output;
        }
        if state.renew_by.is_some() && state.phase != Phase::Stopped && at < self.deadline {
            state.renew_by = Some((at + WATCHDOG).min(self.deadline));
        }
        state.phase.text().to_owned()
    }
}

pub(crate) fn desktop_locale(token: &str) -> Option<u16> {
    let (prefix, token) = token.split_at_checked(RECOGNIZERS.len())?;
    if !prefix.eq_ignore_ascii_case(RECOGNIZERS) { return None; }
    let mut parts = token.split('-');
    let [Some(vendor), Some(locale), Some(version), Some(tier), None] = [
        parts.next(), parts.next(), parts.next(), parts.next(), parts.next(),
    ] else { return None; };
    if !vendor.eq_ignore_ascii_case("MS") || version != "80" || !tier.eq_ignore_ascii_case("DESK")
        || locale.is_empty() || locale.len() > 5 || !locale.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    locale.parse().ok().filter(|locale| *locale != 0)
}

pub(crate) fn language(input: &[u8]) -> Option<Option<u16>> {
    Some(match input {
        b"auto" => None,
        b"fr" => Some(1036),
        b"en-us" => Some(1033),
        b"en-gb" => Some(2057),
        b"de" => Some(1031),
        b"es" => Some(3082),
        b"it" => Some(1040),
        b"ja" => Some(1041),
        b"zh-cn" => Some(2052),
        b"zh-tw" => Some(1028),
        _ => return None,
    })
}

#[derive(Default)]
pub(crate) struct Transcript {
    value: String,
    units: usize,
}

impl Transcript {
    pub(crate) fn append(&mut self, phrase: &str) {
        let phrase = phrase.trim();
        let mut last_space = true;
        if !self.value.is_empty() && self.units < MAX_TRANSCRIPT {
            self.value.push(' ');
            self.units += 1;
        }
        for character in phrase.chars() {
            if matches!(character, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { continue; }
            if character.is_whitespace() {
                if last_space { continue; }
                if self.units == MAX_TRANSCRIPT { break; }
                self.value.push(' ');
                self.units += 1;
                last_space = true;
                continue;
            }
            if character.is_control() { continue; }
            if self.units + character.len_utf16() > MAX_TRANSCRIPT { break; }
            self.value.push(character);
            self.units += character.len_utf16();
            last_space = false;
        }
        let trimmed = self.value.trim_end().len();
        self.units -= self.value.len() - trimmed;
        self.value.truncate(trimmed);
    }

    pub(crate) fn finish(self) -> Option<String> { (!self.value.is_empty()).then_some(self.value) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_recognition_to_the_installed_microsoft_desktop_token_family() {
        assert_eq!(desktop_locale(&format!("{RECOGNIZERS}MS-1036-80-DESK")), Some(1036));
        assert!(desktop_locale(&format!("{RECOGNIZERS}MS-1036-110-WINMO-DNN")).is_none());
        assert!(desktop_locale(&format!("{RECOGNIZERS}Other-1036-80-DESK")).is_none());
        assert!(desktop_locale("HKCU\\SOFTWARE\\Microsoft\\Speech\\Recognizers\\Tokens\\MS-1036-80-DESK").is_none());
        assert_eq!(language(b"auto"), Some(None));
        assert_eq!(language(b"fr"), Some(Some(1036)));
        assert_eq!(language(b"fr\0"), None);
    }

    #[test]
    fn keeps_only_bounded_plain_text_without_splitting_surrogate_pairs() {
        let mut text = Transcript::default();
        text.append("  Bonjour,\n  comment ça va ? ");
        text.append("\u{202e}\0Très bien.");
        assert_eq!(text.finish().as_deref(), Some("Bonjour, comment ça va ? Très bien."));
        let mut text = Transcript::default();
        text.append(&"x".repeat(MAX_TRANSCRIPT - 1));
        text.append("🌙");
        assert_eq!(text.finish().unwrap().encode_utf16().count(), MAX_TRANSCRIPT - 1);
        assert!(Transcript::default().finish().is_none());
    }

    #[test]
    fn long_capture_renewals_cannot_extend_the_hard_end() {
        let start = Instant::now();
        let job = Capture::new(1, Mode::Long, start);
        assert!(job.started(start));
        for millis in (200..30_000).step_by(200) {
            let at = start + Duration::from_millis(millis);
            assert_eq!(job.poll(|| at), "playing");
            assert!(job.can_play(at));
        }
        assert!(!job.can_play(start + LONG_LIMIT));
        job.finish("text:Bonjour".to_owned(), start + LONG_LIMIT);
        assert_eq!(job.poll(|| start + LONG_LIMIT), "text:Bonjour");
        assert_eq!(job.poll(|| start + LONG_LIMIT), "stopped");
    }

    #[test]
    fn a_missed_renewal_or_cancellation_cannot_revive_a_long_worker_or_its_output() {
        let start = Instant::now();
        let missed = Capture::new(1, Mode::Long, start);
        assert_eq!(missed.poll(|| start + WATCHDOG), "cancelled");
        assert!(!missed.started(start + WATCHDOG));
        missed.finish("text:Trop tard".to_owned(), start + WATCHDOG);
        assert_eq!(missed.poll(|| start + WATCHDOG * 2), "cancelled");
        assert!(!missed.keep_result(start + WATCHDOG));

        let cancelled = Capture::new(2, Mode::Long, start);
        assert!(cancelled.started(start));
        cancelled.cancel();
        assert!(!cancelled.can_play(start));
        cancelled.finish("text:A effacer".to_owned(), start);
        assert_eq!(cancelled.poll(|| start), "cancelled");
    }

    #[test]
    fn manual_finish_keeps_one_bounded_result_and_the_legacy_capture_still_ends_at_ten_seconds() {
        let start = Instant::now();
        let job = Capture::new(1, Mode::Long, start);
        assert!(job.started(start));
        assert!(job.stop(start));
        assert!(!job.can_play(start));
        job.finish("text:A relire".to_owned(), start);
        assert!(job.keep_result(start));
        assert_eq!(job.poll(|| start + RESULT_LIFETIME), "stopped");
        assert!(!job.keep_result(start + RESULT_LIFETIME));

        let old = Capture::new(2, Mode::Short, start);
        assert!(old.started(start));
        assert!(old.can_play(start + SHORT_LIMIT - Duration::from_millis(1)));
        assert!(!old.can_play(start + SHORT_LIMIT));
        old.finish("text:Ancienne capture".to_owned(), start + SHORT_LIMIT);
        assert_eq!(old.poll(|| start + SHORT_LIMIT), "text:Ancienne capture");
    }
}
