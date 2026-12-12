/* SPDX-License-Identifier: GPL-3.0-or-later */

#[derive(Default)]
pub(crate) struct CallTimer {
    account: Option<u64>,
    gateway_session: Option<u64>,
    call: Option<Call>,
    pending: Option<JoinRequest>,
    enabled: bool,
    local_requests: bool,
    generation: u64,
}

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
pub(crate) struct Location {
    pub(crate) channel: u64,
    pub(crate) guild: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) enum VoiceUpdate {
    Joined(Location),
    Left { guild: Option<u64> },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CallScope {
    pub(crate) account: u64,
    pub(crate) location: Location,
    pub(crate) started: u64,
    generation: u64,
}

struct Call {
    location: Location,
    started: u64,
    voice_session: u64,
}

#[derive(Clone, Copy)]
struct JoinRequest {
    channel: u64,
    selected_at: u64,
}

const JOIN_CONFIRMATION_MS: u64 = 15_000;

impl CallTimer {
    pub(crate) fn set_local_requests(&mut self, available: bool) {
        if self.local_requests != available {
            self.local_requests = available;
            self.call = None;
            self.pending = None;
        }
    }

    pub(crate) fn set_account(&mut self, account: Option<u64>) {
        if self.account != account {
            self.account = account;
            self.gateway_session = None;
            self.call = None;
            self.pending = None;
        }
    }

    pub(crate) fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        if !enabled {
            self.call = None;
            self.pending = None;
        }
    }

    pub(crate) fn ready(&mut self, account: u64, session: u64) {
        if self.account == Some(account) && self.gateway_session != Some(session) {
            self.gateway_session = Some(session);
            self.call = None;
            self.pending = None;
        }
    }

    #[cfg(any(test, feature = "local-voice-intent"))]
    pub(crate) fn requested_join(&mut self, account: u64, channel: u64, now: u64) {
        if !self.local_requests || !self.enabled || self.account != Some(account) || channel == 0 {
            return;
        }
        self.pending = self.call.as_ref().is_none_or(|call| call.location.channel != channel)
            .then_some(JoinRequest { channel, selected_at: now });
    }

    pub(crate) fn observe(&mut self, account: u64, voice_session: u64, update: VoiceUpdate, now: u64) {
        if !self.enabled || self.account != Some(account)
            || (!self.local_requests && self.gateway_session != Some(voice_session))
        {
            return;
        }
        self.pending = self.pending.filter(|pending| {
            now.checked_sub(pending.selected_at).is_some_and(|age| age <= JOIN_CONFIRMATION_MS)
        });
        let current_session = self.call.as_ref().is_some_and(|call| call.voice_session == voice_session);
        match update {
            VoiceUpdate::Joined(location) => {
                if current_session && self.call.as_ref().is_some_and(|call| call.location == location) {
                    return;
                }
                if !self.local_requests || self.pending.is_some_and(|pending| pending.channel == location.channel) {
                    self.pending = None;
                    self.generation = self.generation.wrapping_add(1);
                    self.call = Some(Call { location, started: now, voice_session });
                } else if current_session {
                    // A server-side move was not selected in this client.
                    self.call = None;
                }
            }
            VoiceUpdate::Left { guild } => {
                if current_session && self.call.as_ref().is_some_and(|call| call.location.guild == guild) {
                    self.call = None;
                }
            }
        }
    }

    pub(crate) fn scope(&self) -> Option<CallScope> {
        let call = self.call.as_ref()?;
        Some(CallScope {
            account: self.account?, location: call.location, started: call.started, generation: self.generation,
        })
    }

    pub(crate) fn end_private_call(&mut self, account: u64, channel: u64) {
        if self.account != Some(account) {
            return;
        }
        if self.call.as_ref().is_some_and(|call| call.location == (Location { channel, guild: None })) {
            self.call = None;
        }
        if self.pending.is_some_and(|pending| pending.channel == channel) {
            self.pending = None;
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
    fn confirmed_private_call_does_not_restart_on_duplicate_presence_and_only_ends_in_scope() {
        let mut timer = tracker();
        timer.observe(1, 22, joined(4, None), 100);
        assert_eq!(timer.elapsed(150), None);
        timer.observe(1, 21, joined(4, None), 200);
        timer.observe(1, 21, joined(4, None), 250);
        timer.end_private_call(2, 4);
        timer.end_private_call(1, 5);
        assert_eq!(timer.elapsed(300), Some(100));
        timer.end_private_call(1, 4);
        assert_eq!(timer.elapsed(350), None);
        timer.observe(1, 21, joined(4, Some(9)), 400);
        timer.end_private_call(1, 4);
        assert_eq!(timer.elapsed(450), Some(50));
    }

    #[test]
    fn a_private_call_end_revokes_matching_local_join_intent() {
        let mut timer = tracker();
        timer.set_local_requests(true);
        timer.requested_join(1, 4, 100);
        timer.end_private_call(1, 4);
        timer.observe(1, 55, joined(4, None), 200);
        assert_eq!(timer.elapsed(300), None);
        timer.requested_join(1, 4, 400);
        timer.observe(1, 55, joined(4, None), 500);
        assert_eq!(timer.elapsed(600), Some(100));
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
    fn observed_local_selection_confirms_a_distinct_voice_session_and_ignores_unrelated_events() {
        let mut timer = tracker();
        timer.set_local_requests(true);
        timer.observe(1, 21, joined(4, Some(9)), 100);
        timer.observe(1, 82, joined(4, Some(9)), 101);
        assert_eq!(timer.elapsed(102), None);

        timer.requested_join(1, 4, 103);
        timer.observe(2, 82, joined(4, Some(9)), 104);
        timer.observe(1, 82, joined(5, Some(9)), 105);
        assert_eq!(timer.elapsed(106), None);
        timer.observe(1, 82, joined(4, Some(9)), 107);
        assert_eq!(timer.elapsed(117), Some(10));

        timer.observe(1, 21, VoiceUpdate::Left { guild: Some(9) }, 118);
        timer.observe(1, 82, joined(4, Some(9)), 119);
        assert_eq!(timer.elapsed(127), Some(20));
        timer.observe(1, 82, VoiceUpdate::Left { guild: Some(9) }, 128);
        assert_eq!(timer.elapsed(129), None);
    }

    #[test]
    fn different_accounts_rollback_expired_requests_and_restarts_require_a_new_selection() {
        let mut timer = tracker();
        timer.set_local_requests(true);
        timer.requested_join(2, 4, 100);
        timer.observe(1, 82, joined(4, None), 101);
        timer.requested_join(1, 0, 102);
        timer.observe(1, 82, joined(4, None), 103);
        assert_eq!(timer.elapsed(104), None);

        timer.requested_join(1, 4, 200);
        timer.observe(1, 82, joined(4, None), 200 + JOIN_CONFIRMATION_MS + 1);
        assert_eq!(timer.elapsed(201 + JOIN_CONFIRMATION_MS), None);
        timer.requested_join(1, 4, 300);
        timer.observe(1, 82, joined(4, None), 299);
        assert_eq!(timer.elapsed(301), None);

        timer.requested_join(1, 4, 400);
        timer.set_account(Some(2));
        timer.observe(2, 82, joined(4, None), 401);
        timer.set_account(Some(1));
        timer.observe(1, 82, joined(4, None), 402);
        assert_eq!(timer.elapsed(403), None);
        timer.ready(1, 21);
        timer.requested_join(1, 4, 404);
        timer.ready(1, 22);
        timer.observe(1, 82, joined(4, None), 405);
        assert_eq!(timer.elapsed(406), None);

        timer.requested_join(1, 4, 407);
        timer.set_enabled(false);
        timer.set_enabled(true);
        timer.observe(1, 82, joined(4, None), 408);
        assert_eq!(timer.elapsed(409), None);
    }

    #[test]
    fn selected_moves_restart_the_timer_but_spontaneous_moves_clear_it() {
        let mut timer = tracker();
        timer.set_local_requests(true);
        timer.requested_join(1, 4, 100);
        timer.observe(1, 82, joined(4, Some(9)), 101);
        timer.requested_join(1, 5, 102);
        timer.requested_join(1, 6, 105);
        timer.observe(1, 91, joined(5, Some(9)), 106);
        assert_eq!(timer.elapsed(107), Some(6));
        timer.observe(1, 91, joined(6, Some(9)), 108);
        timer.observe(1, 82, VoiceUpdate::Left { guild: Some(9) }, 109);
        assert_eq!(timer.elapsed(113), Some(5));
        timer.observe(1, 91, joined(7, Some(9)), 114);
        assert_eq!(timer.elapsed(115), None);
        timer.observe(1, 91, joined(7, Some(9)), 116);
        assert_eq!(timer.elapsed(117), None);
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
