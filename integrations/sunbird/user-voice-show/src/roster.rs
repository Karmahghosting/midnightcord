/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::HashMap;

const MAX_PARTICIPANTS: usize = 128;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Room {
    pub guild: Option<u64>,
    pub channel: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Badge {
    Connected,
    Muted,
    Deafened,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum VoiceState {
    Joined(Room, Badge),
    Left(Option<u64>),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Change {
    None,
    One(u64),
    All,
}

#[derive(Default)]
pub struct Roster {
    account: Option<u64>,
    room: Option<Room>,
    participants: HashMap<u64, Badge>,
}

impl Roster {
    pub fn scope(&self) -> Option<(u64, Room)> {
        self.account.zip(self.room)
    }

    pub fn set_account(&mut self, account: Option<u64>) -> Change {
        if self.account == account {
            return Change::None;
        }
        self.account = account;
        self.clear()
    }

    pub fn clear(&mut self) -> Change {
        self.room = None;
        if self.participants.is_empty() {
            return Change::None;
        }
        self.participants.clear();
        Change::All
    }

    pub fn badge(&self, account: Option<u64>, user: u64) -> Option<Badge> {
        if account.is_none() || self.account != account || self.room.is_none() {
            return None;
        }
        self.participants.get(&user).copied()
    }

    pub fn observe(&mut self, user: u64, event: VoiceState) -> Change {
        let Some(account) = self.account else { return Change::None };
        if user == account {
            return match event {
                VoiceState::Joined(room, badge) if self.room != Some(room) => {
                    self.clear();
                    self.room = Some(room);
                    self.participants.insert(user, badge);
                    Change::All
                }
                VoiceState::Joined(_, badge) => self.remember(user, badge),
                VoiceState::Left(guild) if self.room.is_some_and(|room| room.guild == guild) => self.clear(),
                VoiceState::Left(_) => Change::None,
            };
        }

        let Some(active) = self.room else { return Change::None };
        match event {
            VoiceState::Joined(room, badge) if room == active => self.remember(user, badge),
            VoiceState::Joined(room, _) if room.guild == active.guild => self.forget(user),
            VoiceState::Left(guild) if guild == active.guild => self.forget(user),
            _ => Change::None,
        }
    }

    pub fn observe_peers(&mut self, scope: (u64, Room), rows: &[(u64, VoiceState)]) -> Change {
        if self.scope() != Some(scope) {
            return Change::None;
        }
        let (account, room) = scope;
        // A contradictory local row may refer to another device. Let the individual
        // update confirm a move before changing the room or decorating any new peers.
        if rows.iter().any(|&(user, voice)| {
            user == account && !matches!(voice, VoiceState::Joined(joined, _) if joined == room)
        }) {
            return Change::None;
        }
        let mut change = Change::None;
        for &(user, voice) in rows {
            if user != account && self.observe(user, voice) != Change::None {
                change = Change::All;
            }
        }
        change
    }

    fn remember(&mut self, user: u64, badge: Badge) -> Change {
        if self.participants.len() >= MAX_PARTICIPANTS && !self.participants.contains_key(&user) {
            return Change::None;
        }
        if self.participants.insert(user, badge) == Some(badge) { Change::None } else { Change::One(user) }
    }

    fn forget(&mut self, user: u64) -> Change {
        if self.participants.remove(&user).is_some() { Change::One(user) } else { Change::None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: Room = Room { guild: Some(51), channel: 101 };
    const OTHER: Room = Room { guild: Some(51), channel: 102 };
    const SEPARATE: Room = Room { guild: Some(52), channel: 201 };
    const DM: Room = Room { guild: None, channel: 301 };
    const ME: u64 = 10;

    fn joined(room: Room) -> VoiceState { VoiceState::Joined(room, Badge::Connected) }

    #[test]
    fn requires_own_voice_event_and_exact_room() {
        let mut roster = Roster::default();
        assert_eq!(roster.observe(ME, joined(FIRST)), Change::None);
        roster.set_account(Some(ME));
        assert_eq!(roster.observe(20, joined(FIRST)), Change::None);
        assert_eq!(roster.observe(ME, joined(FIRST)), Change::All);
        assert_eq!(roster.observe(20, joined(OTHER)), Change::None);
        assert_eq!(roster.observe(20, joined(SEPARATE)), Change::None);
        assert_eq!(roster.observe(20, joined(DM)), Change::None);
        assert_eq!(roster.observe(20, joined(FIRST)), Change::One(20));
        assert_eq!(roster.observe(20, joined(FIRST)), Change::None);
        assert_eq!(roster.badge(Some(ME), 20), Some(Badge::Connected));
    }

    #[test]
    fn tracks_badge_updates_and_removes_only_matching_participants() {
        let mut roster = Roster::default();
        roster.set_account(Some(ME));
        roster.observe(ME, joined(FIRST));
        roster.observe(20, VoiceState::Joined(FIRST, Badge::Muted));
        assert_eq!(roster.badge(Some(ME), 20), Some(Badge::Muted));
        assert_eq!(roster.observe(20, VoiceState::Joined(FIRST, Badge::Deafened)), Change::One(20));
        assert_eq!(roster.badge(Some(ME), 20), Some(Badge::Deafened));
        assert_eq!(roster.observe(20, VoiceState::Left(SEPARATE.guild)), Change::None);
        assert_eq!(roster.observe(20, joined(OTHER)), Change::One(20));
        assert_eq!(roster.badge(Some(ME), 20), None);
    }

    #[test]
    fn own_move_leave_and_account_switch_forget_prior_rooms() {
        let mut roster = Roster::default();
        roster.set_account(Some(ME));
        roster.observe(ME, joined(FIRST));
        roster.observe(20, joined(FIRST));
        assert_eq!(roster.observe(ME, joined(SEPARATE)), Change::All);
        assert_eq!(roster.badge(Some(ME), 20), None);
        roster.observe(25, joined(SEPARATE));
        assert_eq!(roster.observe(ME, VoiceState::Left(FIRST.guild)), Change::None);
        assert_eq!(roster.observe(ME, VoiceState::Left(DM.guild)), Change::None);
        assert_eq!(roster.badge(Some(ME), 25), Some(Badge::Connected));
        assert_eq!(roster.observe(ME, joined(DM)), Change::All);
        assert_eq!(roster.badge(Some(ME), 25), None);
        roster.observe(30, joined(DM));
        assert_eq!(roster.observe(ME, VoiceState::Left(SEPARATE.guild)), Change::None);
        assert_eq!(roster.badge(Some(ME), 30), Some(Badge::Connected));
        assert_eq!(roster.observe(ME, VoiceState::Left(DM.guild)), Change::All);
        assert_eq!(roster.observe(30, joined(DM)), Change::None);
        assert_eq!(roster.badge(Some(ME), 30), None);
        roster.observe(ME, joined(FIRST));
        roster.observe(20, joined(FIRST));
        assert_eq!(roster.observe(ME, VoiceState::Left(FIRST.guild)), Change::All);
        assert_eq!(roster.badge(Some(ME), 20), None);
        roster.observe(ME, joined(FIRST));
        roster.observe(20, joined(FIRST));
        assert_eq!(roster.badge(Some(40), 20), None);
        assert_eq!(roster.set_account(Some(40)), Change::All);
        assert_eq!(roster.observe(ME, joined(FIRST)), Change::None);
        assert_eq!(roster.badge(Some(40), 20), None);
    }

    #[test]
    fn bounds_cached_ids_and_ignores_overflow_until_a_slot_is_free() {
        let mut roster = Roster::default();
        roster.set_account(Some(ME));
        roster.observe(ME, joined(FIRST));
        for user in 100..500 {
            roster.observe(user, joined(FIRST));
        }
        assert_eq!(roster.participants.len(), MAX_PARTICIPANTS);
        assert_eq!(roster.badge(Some(ME), 499), None);
        roster.observe(100, VoiceState::Left(FIRST.guild));
        assert_eq!(roster.observe(499, joined(FIRST)), Change::One(499));
        assert_eq!(roster.participants.len(), MAX_PARTICIPANTS);
    }
}
