/* SPDX-License-Identifier: GPL-3.0-or-later */

#[derive(Default)]
pub(crate) struct CallTimer {
    account: Option<u64>,
    device: Option<u64>,
    call: Option<Call>,
    enabled: bool,
}

#[derive(PartialEq, Eq, Clone, Copy)]
pub(crate) struct Location {
    pub(crate) channel: u64,
    pub(crate) guild: Option<u64>,
}

pub(crate) enum VoiceUpdate {
    Joined(Location),
    Left { guild: Option<u64> },
}

struct Call {
    location: Location,
    started: u64,
}

impl CallTimer {
    pub(crate) fn set_account(&mut self, account: Option<u64>) {
        if self.account != account {
            self.account = account;
            self.device = None;
            self.call = None;
        }
    }

    pub(crate) fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        if !enabled {
            self.call = None;
        }
    }

    pub(crate) fn ready(&mut self, account: u64, device: u64) {
        if self.account == Some(account) && self.device != Some(device) {
            self.device = Some(device);
            self.call = None;
        }
    }

    pub(crate) fn observe(&mut self, account: u64, device: u64, update: VoiceUpdate, now: u64) {
        if !self.enabled || self.account != Some(account) || self.device != Some(device) {
            return;
        }
        match update {
            VoiceUpdate::Joined(location) => {
                if self.call.as_ref().is_none_or(|call| call.location != location) {
                    self.call = Some(Call { location, started: now });
                }
            }
            VoiceUpdate::Left { guild } => {
                if self.call.as_ref().is_some_and(|call| call.location.guild == guild) {
                    self.call = None;
                }
            }
        }
    }

    pub(crate) fn elapsed(&self, now: u64) -> Option<u64> {
        self.call.as_ref().map(|call| now.saturating_sub(call.started))
    }
}

pub(crate) fn format_time(ms: u64, human: bool, show_seconds: bool) -> String {
    use std::fmt::Write as _;

    let total_seconds = ms / 1_000;
    let days = total_seconds / 86_400;
    let hours = (total_seconds / 3_600) % 24;
    let minutes = (total_seconds / 60) % 60;
    let seconds = total_seconds % 60;
    if human {
        let mut time = if days > 0 {
            format!("{days}d {hours}h {minutes}m")
        } else if hours > 0 || !show_seconds {
            format!("{hours}h {minutes}m")
        } else if minutes > 0 {
            format!("{minutes}m")
        } else {
            String::new()
        };
        if show_seconds {
            if !time.is_empty() {
                time.push(' ');
            }
            let _ = write!(time, "{seconds}s");
        }
        return time;
    }

    let mut time = match (days, hours, show_seconds) {
        (days, _, _) if days > 0 => format!("{days}:{hours:02}:{minutes:02}"),
        (0, 0, true) => format!("{minutes:02}"),
        _ => format!("{hours:02}:{minutes:02}"),
    };
    if show_seconds {
        let _ = write!(time, ":{seconds:02}");
    }
    time
}

#[cfg(test)]
mod tests {
    use super::*;

    fn joined(channel: u64, guild: Option<u64>) -> VoiceUpdate {
        VoiceUpdate::Joined(Location { channel, guild })
    }

    fn tracker() -> CallTimer {
        let mut timer = CallTimer::default();
        timer.set_account(Some(1));
        timer.ready(1, 21);
        timer.set_enabled(true);
        timer
    }

    #[test]
    fn tracks_local_join_keeps_start_on_mute_events_and_restarts_on_move() {
        let mut timer = tracker();
        timer.observe(1, 21, joined(4, Some(9)), 100);
        timer.observe(1, 21, joined(4, Some(9)), 200);
        assert_eq!(timer.elapsed(300), Some(200));
        timer.observe(1, 21, joined(5, Some(9)), 300);
        assert_eq!(timer.elapsed(350), Some(50));
        assert_eq!(timer.elapsed(299), Some(0));
        timer.observe(1, 21, VoiceUpdate::Left { guild: Some(9) }, 400);
        assert_eq!(timer.elapsed(450), None);
    }

    #[test]
    fn ignores_another_account_device_or_old_guild_leaving() {
        let mut timer = tracker();
        timer.observe(2, 21, joined(4, Some(9)), 100);
        timer.observe(1, 22, joined(4, Some(9)), 101);
        assert_eq!(timer.elapsed(200), None);
        timer.observe(1, 21, joined(4, Some(9)), 200);
        timer.observe(2, 21, VoiceUpdate::Left { guild: Some(9) }, 300);
        timer.observe(1, 22, VoiceUpdate::Left { guild: Some(9) }, 301);
        timer.observe(1, 21, joined(5, Some(10)), 302);
        timer.observe(1, 21, VoiceUpdate::Left { guild: Some(9) }, 303);
        assert_eq!(timer.elapsed(402), Some(100));
    }

    #[test]
    fn clears_state_on_account_session_and_setting_changes() {
        let mut timer = tracker();
        timer.observe(1, 21, joined(4, None), 200);
        timer.ready(1, 21);
        assert_eq!(timer.elapsed(201), Some(1));
        timer.ready(1, 22);
        timer.observe(1, 21, joined(4, None), 202);
        assert_eq!(timer.elapsed(203), None);
        timer.observe(1, 22, joined(4, None), 204);
        timer.set_account(Some(2));
        timer.observe(1, 22, joined(4, None), 205);
        timer.observe(2, 22, joined(4, None), 206);
        assert_eq!(timer.elapsed(207), None);
        timer.ready(2, 22);
        timer.observe(2, 22, joined(4, None), 208);
        timer.set_enabled(false);
        timer.observe(2, 22, joined(4, None), 209);
        timer.set_enabled(true);
        assert_eq!(timer.elapsed(210), None);
        timer.observe(2, 22, joined(4, None), 211);
        timer.observe(2, 22, VoiceUpdate::Left { guild: None }, 212);
        assert_eq!(timer.elapsed(213), None);
    }

    #[test]
    fn formats_classic_stopwatch_and_verbose_times_with_optional_seconds() {
        assert_eq!(format_time(500, false, true), "00:00");
        assert_eq!(format_time(500, true, true), "0s");
        assert_eq!(format_time(59_000, false, true), "00:59");
        assert_eq!(format_time(86_400_000 + 3_661_000, false, true), "1:01:01:01");
        assert_eq!(format_time(86_400_000 + 3_661_000, true, true), "1d 1h 1m 1s");
        assert_eq!(format_time(61_000, false, false), "00:01");
        assert_eq!(format_time(61_000, true, false), "0h 1m");
    }
}
