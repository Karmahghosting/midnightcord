/* SPDX-License-Identifier: GPL-3.0-or-later */

const SECONDS_PER_DAY: i64 = 86_400;

fn digit(byte: u8) -> Option<u16> {
    byte.is_ascii_digit().then(|| u16::from(byte - b'0'))
}

fn parse_clock(text: &str) -> Option<u16> {
    let &[h1, h2, b':', m1, m2] = text.as_bytes() else {
        return None;
    };
    let hours = 10 * digit(h1)? + digit(h2)?;
    let minutes = 10 * digit(m1)? + digit(m2)?;
    (hours < 24 && minutes < 60).then_some(hours * 60 + minutes)
}

#[derive(Clone, Copy)]
pub(crate) struct Schedule {
    start: u16,
    end: u16,
}

impl Schedule {
    pub(crate) fn new(start: &str, end: &str) -> Option<Self> {
        let start = parse_clock(start)?;
        let end = parse_clock(end)?;
        (start != end).then_some(Self { start, end })
    }

    fn contains(self, local_minute: u16) -> bool {
        if self.start < self.end {
            (self.start..self.end).contains(&local_minute)
        } else {
            local_minute >= self.start || local_minute < self.end
        }
    }
}

pub(crate) fn local_minute(epoch_ms: u64, offset: Option<i32>) -> Option<u16> {
    let offset = i64::from(offset?);
    if offset.abs() >= SECONDS_PER_DAY {
        return None;
    }
    let utc_seconds = i64::try_from(epoch_ms / 1000).ok()?;
    u16::try_from((utc_seconds + offset).rem_euclid(SECONDS_PER_DAY) / 60).ok()
}

enum Sound<Lease> {
    Unmuted,
    Muted { _lease: Lease },
    Unavailable,
}

pub(crate) struct QuietSounds<Lease> {
    schedule: Option<Schedule>,
    sound: Sound<Lease>,
    polling: bool,
}

impl<Lease> QuietSounds<Lease> {
    pub(crate) const fn new() -> Self {
        Self { schedule: None, sound: Sound::Unmuted, polling: false }
    }

    pub(crate) fn configure(&mut self, schedule: Option<Schedule>) -> bool {
        self.schedule = schedule;
        if !self.enabled() {
            self.sound = Sound::Unmuted;
            return false;
        }
        let start = !self.polling;
        self.polling = true;
        start
    }

    pub(crate) const fn enabled(&self) -> bool {
        self.schedule.is_some()
    }

    pub(crate) fn continue_polling(&mut self) -> bool {
        self.polling = self.enabled();
        self.polling
    }

    pub(crate) fn refresh<E>(
        &mut self,
        local_minute: Option<u16>,
        mute: impl FnOnce() -> Result<Lease, E>,
    ) -> Result<(), E> {
        let quiet = self.schedule.zip(local_minute).is_some_and(|(schedule, minute)| schedule.contains(minute));
        if !quiet {
            self.sound = Sound::Unmuted;
        } else if matches!(self.sound, Sound::Unmuted) {
            // Report an unavailable host once per quiet window.
            self.sound = Sound::Unavailable;
            self.sound = Sound::Muted { _lease: mute()? };
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, rc::Rc};

    #[test]
    fn classic_clock_format_and_boundaries() {
        let night = Schedule::new("22:00", "08:00").unwrap();
        for minute in [1320, 1439, 0, 479] {
            assert!(night.contains(minute));
        }
        for minute in [480, 1319] {
            assert!(!night.contains(minute));
        }
        let midday = Schedule::new("11:30", "12:45").unwrap();
        for minute in [690, 764] {
            assert!(midday.contains(minute));
        }
        for minute in [0, 689, 765] {
            assert!(!midday.contains(minute));
        }
        for invalid in ["24:00", "12:60", "8:00", " 08:00", "08:00\n", "é:00"] {
            assert!(Schedule::new(invalid, "08:00").is_none());
        }
        assert!(Schedule::new("08:00", "08:00").is_none());
    }

    #[test]
    fn signed_offsets_cross_midnight_and_are_used_on_every_sample() {
        let half_past_midnight = 30 * 60 * 1000;
        assert_eq!(local_minute(half_past_midnight, Some(-3600)), Some(1410));
        assert_eq!(local_minute(half_past_midnight, Some(3600)), Some(90));
        assert_eq!(local_minute(half_past_midnight, Some(7200)), Some(150));
        assert_eq!(local_minute(half_past_midnight + 86_400_000, Some(7200)), Some(150));
        assert_eq!(local_minute(half_past_midnight, Some(19_800)), Some(360));
        assert_eq!(local_minute(half_past_midnight, None), None);
        assert_eq!(local_minute(half_past_midnight, Some(i32::MIN)), None);
    }

    #[test]
    fn releases_only_its_own_mute_and_keeps_one_poller() {
        struct Lease(Rc<Cell<usize>>);
        impl Drop for Lease {
            fn drop(&mut self) {
                self.0.set(self.0.get() - 1);
            }
        }
        let held = Rc::new(Cell::new(1)); // An independent volume plugin.
        let take = || {
            held.set(held.get() + 1);
            Ok::<_, ()>(Lease(Rc::clone(&held)))
        };
        let mut state = QuietSounds::new();
        let schedule = Schedule::new("22:00", "08:00");
        assert!(state.configure(schedule));
        assert!(!state.configure(schedule));
        state.refresh(Some(0), take).unwrap();
        state.refresh(Some(1), take).unwrap();
        assert_eq!(held.get(), 2);
        state.refresh(Some(480), take).unwrap();
        assert_eq!(held.get(), 1);
        state.refresh(Some(1320), take).unwrap();
        state.refresh(None, take).unwrap();
        assert_eq!(held.get(), 1);
        state.refresh(Some(1320), take).unwrap();
        assert!(!state.configure(None));
        assert_eq!(held.get(), 1);
        assert!(!state.configure(schedule)); // Reuse the still-sleeping poller.
        assert!(state.continue_polling());
        assert!(!state.configure(None));
        assert!(!state.continue_polling()); // It can now exit.
        assert!(state.configure(schedule));
        state.refresh(Some(1320), take).unwrap();
        drop(state);
        assert_eq!(held.get(), 1);
    }

    #[test]
    fn reports_an_unsupported_mute_once_per_window() {
        let mut state: QuietSounds<()> = QuietSounds::new();
        state.configure(Schedule::new("22:00", "08:00"));
        assert_eq!(state.refresh(Some(0), || Err("unavailable")), Err("unavailable"));
        state.refresh(Some(1), || -> Result<(), ()> { panic!("already tried") }).unwrap();
        state.refresh(Some(480), || -> Result<(), ()> { panic!("outside schedule") }).unwrap();
        assert_eq!(state.refresh(Some(1320), || Err("unavailable")), Err("unavailable"));
    }
}
