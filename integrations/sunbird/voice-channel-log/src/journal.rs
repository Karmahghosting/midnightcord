/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, VecDeque};
use std::num::NonZeroU64;

const MAX_ENTRIES: usize = 48;
const MAX_PARTICIPANTS: usize = 256;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Room {
    pub(crate) channel: u64,
    pub(crate) guild: Option<u64>,
}

impl Room {
    pub(crate) fn matches_displayed(self, channel: Option<u64>, guild: Option<u64>) -> bool {
        channel == Some(self.channel) && guild.is_none_or(|guild| self.guild == Some(guild))
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Location {
    Joined(Room),
    Left(Option<u64>),
}

#[derive(Clone, Copy, Default)]
pub(crate) struct SelfMuteFlags {
    pub(crate) muted: Option<bool>,
    pub(crate) deafened: Option<bool>,
}

impl SelfMuteFlags {
    fn changes(&mut self, next: Self) -> [Option<Action>; 2] {
        [
            observed_change(&mut self.muted, next.muted, Action::SelfMuted),
            observed_change(&mut self.deafened, next.deafened, Action::SelfDeafened),
        ]
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Flags {
    pub(crate) muted: Option<bool>,
    pub(crate) deafened: Option<bool>,
    pub(crate) video: Option<bool>,
    pub(crate) stream: Option<bool>,
    pub(crate) self_mute: SelfMuteFlags,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Joined,
    Left,
    MovedOut,
    Muted(bool),
    Deafened(bool),
    SelfMuted(bool),
    SelfDeafened(bool),
    Video(bool),
    Stream(bool),
    Soundboard(Option<NonZeroU64>),
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Filters {
    pub(crate) join_leave: bool,
    pub(crate) mute_deafen: bool,
    pub(crate) video: bool,
    pub(crate) stream: bool,
    pub(crate) soundboard: bool,
}

impl Filters {
    fn logs(self, action: Action) -> bool {
        match action {
            Action::Joined | Action::Left | Action::MovedOut => self.join_leave,
            Action::Muted(_) | Action::Deafened(_) | Action::SelfMuted(_) | Action::SelfDeafened(_) => self.mute_deafen,
            Action::Video(_) => self.video,
            Action::Stream(_) => self.stream,
            Action::Soundboard(_) => self.soundboard,
        }
    }
}

struct Member {
    name: Option<String>,
    flags: Flags,
    present: bool,
    private_device: Option<u64>,
}

#[derive(Debug)]
pub(crate) struct Entry {
    pub(crate) at_ms: u64,
    pub(crate) elapsed_ms: u64,
    pub(crate) user: u64,
    pub(crate) name: Option<String>,
    pub(crate) action: Action,
}

#[derive(Default)]
pub(crate) struct Journal {
    account: Option<u64>,
    device: Option<u64>,
    room: Option<Room>,
    pending_move: bool,
    started: u64,
    own_mute: SelfMuteFlags,
    members: BTreeMap<u64, Member>,
    roster_confirmed: bool,
    entries: VecDeque<Entry>,
    revision: u64,
}

impl Journal {
    fn clear(&mut self) {
        self.pending_move = false;
        self.own_mute = SelfMuteFlags::default();
        self.members.clear();
        self.invalidate_roster();
        self.entries.clear();
        self.revision = self.revision.wrapping_add(1);
    }

    pub(crate) fn set_account(&mut self, account: Option<u64>) {
        if self.account != account {
            self.account = account;
            self.device = None;
            self.room = None;
            self.clear();
        }
    }

    pub(crate) fn ready(&mut self, account: u64, device: u64) {
        if self.account == Some(account) && self.device != Some(device) {
            self.device = Some(device);
            self.room = None;
            self.clear();
        }
    }

    pub(crate) fn own_state(
        &mut self,
        account: u64,
        device: u64,
        location: Location,
        now: u64,
        record_arrival: bool,
    ) {
        if self.account != Some(account) || self.device != Some(device) {
            return;
        }
        let next = match location {
            Location::Joined(room) => Some(room),
            Location::Left(guild) if self.room.is_some_and(|room| room.guild == guild) => None,
            Location::Left(_) if self.room.is_none() => {
                self.pending_move = false;
                return;
            }
            Location::Left(_) => return,
        };
        if self.room != next {
            let arrived = self.room.is_none() && next.is_some() && !self.pending_move;
            self.room = next;
            self.started = now;
            self.clear();
            if arrived && record_arrival {
                self.append(account, Some("Toi".to_owned()), Action::Joined, now);
            }
        }
    }

    pub(crate) fn room(&self, account: Option<u64>) -> Option<Room> {
        if account.is_some() && self.account == account { self.room } else { None }
    }

    pub(crate) fn invalidate_roster(&mut self) {
        self.roster_confirmed = false;
    }

    pub(crate) fn roster_confirmed(&self) -> bool { self.roster_confirmed }

    pub(crate) fn confirmed_device(&self, account: u64, room: Room, device: u64) -> bool {
        self.room(Some(account)) == Some(room) && self.device == Some(device)
    }

    pub(crate) fn end_private_call(&mut self, account: u64, channel: u64, now: u64) {
        if self.room(Some(account)) == Some(Room { channel, guild: None })
            && let Some(device) = self.device
        {
            self.own_state(account, device, Location::Left(None), now, false);
        }
    }

    pub(crate) fn reset_private_observations(&mut self) {
        if self.room.is_some_and(|room| room.guild.is_none()) {
            self.members.clear();
            self.invalidate_roster();
        }
    }

    pub(crate) fn retain_private_baselines(&mut self, keep: impl Fn(u64) -> bool) {
        let before = self.members.len();
        self.members.retain(|&user, _| keep(user));
        if self.members.len() != before {
            self.invalidate_roster();
        }
    }

    pub(crate) fn seed_roster(
        &mut self,
        account: u64,
        room: Room,
        device: u64,
        occupants: impl Iterator<Item = (u64, Flags, Option<String>)>,
    ) {
        self.replace_roster(account, room, device, occupants.map(|(user, flags, name)| {
            (user, Member { flags, name, present: true, private_device: None })
        }));
    }

    pub(crate) fn seed_private_roster(
        &mut self,
        account: u64,
        room: Room,
        device: u64,
        occupants: impl Iterator<Item = (u64, u64, Flags, Option<String>)>,
    ) {
        if room.guild.is_some() {
            return;
        }
        self.replace_roster(account, room, device, occupants.map(|(user, peer_device, flags, name)| {
            (user, Member { flags, name, present: true, private_device: Some(peer_device) })
        }));
    }

    fn replace_roster(
        &mut self,
        account: u64,
        room: Room,
        device: u64,
        occupants: impl Iterator<Item = (u64, Member)>,
    ) {
        if !self.confirmed_device(account, room, device) {
            self.invalidate_roster();
            return;
        }
        let members: BTreeMap<_, _> = occupants
            .filter(|(user, _)| *user != account)
            .take(MAX_PARTICIPANTS + 1)
            .collect();
        if members.len() >= MAX_PARTICIPANTS {
            // A full roster cannot safely track another arrival.
            self.invalidate_roster();
            return;
        }
        self.members = members;
        self.roster_confirmed = true;
    }

    pub(crate) fn observe_individual(
        &mut self,
        user: u64,
        location: Location,
        flags: Flags,
        name: Option<String>,
        now: u64,
        filters: Filters,
    ) {
        let arrived = self.roster_confirmed
            && matches!(location, Location::Joined(room) if Some(room) == self.room)
            && !self.members.contains_key(&user);
        self.observe(user, location, flags, name, now, filters);
        if arrived && filters.logs(Action::Joined)
            && let Some(name) = self.members.get(&user).map(|member| member.name.clone())
        {
            self.append(user, name, Action::Joined, now);
        }
    }

    pub(crate) fn observe_private(
        &mut self, user: u64, device: u64, location: Location, flags: Flags, name: Option<String>, now: u64, filters: Filters,
    ) {
        let Some(room) = self.room.filter(|room| room.guild.is_none()) else { return };
        if !self.observes(user, location) || self.account == Some(user) { return; }
        let inside = matches!(location, Location::Joined(joined) if joined == room);
        if let Some(member) = self.members.get_mut(&user)
            && member.present && member.private_device != Some(device)
        {
            // An update from a different private voice session cannot prove a departure
            // or a change to the previous device's flags.
            if inside {
                *member = Member { name, flags, present: true, private_device: Some(device) };
            }
            return;
        }
        self.observe_individual(user, location, flags, name, now, filters);
        if inside && let Some(member) = self.members.get_mut(&user) {
            member.private_device = Some(device);
        }
    }

    pub(crate) fn observe_own_mute(
        &mut self,
        account: u64,
        device: u64,
        room: Room,
        flags: SelfMuteFlags,
        now: u64,
        filters: Filters,
    ) {
        if self.room(Some(account)) != Some(room) || self.device != Some(device) {
            return;
        }
        for action in self.own_mute.changes(flags).into_iter().flatten().filter(|action| filters.logs(*action)) {
            self.append(account, Some("Toi".to_owned()), action, now);
        }
    }

    pub(crate) fn end_on_batch_transition(&mut self, account: u64, device: u64, location: Location, now: u64) -> bool {
        let Some(room) = self.room(Some(account)) else { return false };
        let changed = match location {
            Location::Joined(next) => next != room && next.guild == room.guild,
            Location::Left(guild) => guild == room.guild,
        };
        if !changed || self.device != Some(device) {
            return false;
        }
        self.own_state(account, device, Location::Left(room.guild), now, false);
        // The individual update may arrive after the batch. Remember the transition type, not its target.
        self.pending_move = matches!(location, Location::Joined(_));
        true
    }

    pub(crate) fn observes(&self, user: u64, location: Location) -> bool {
        let Some(room) = self.room else { return false };
        match location {
            Location::Joined(next) if next == room => true,
            Location::Joined(next) if next.guild == room.guild => self.members.get(&user).is_some_and(|member| member.present),
            Location::Left(guild) if guild == room.guild => self.members.get(&user).is_some_and(|member| member.present),
            _ => false,
        }
    }

    pub(crate) fn observe(&mut self, user: u64, voice: Location, flags: Flags, name: Option<String>, now: u64, filters: Filters) {
        let Some(room) = self.room else { return };
        if self.account == Some(user) {
            return;
        }
        let transition = match voice {
            Location::Joined(next) if next == room => Action::Joined,
            Location::Joined(next) if room.guild.is_some() && next.guild == room.guild => Action::MovedOut,
            Location::Joined(next) if next.guild == room.guild => Action::Left,
            Location::Left(guild) if guild == room.guild => Action::Left,
            _ => return,
        };
        let present = transition == Action::Joined;
        let at_capacity = self.members.len() >= MAX_PARTICIPANTS;
        let Some(member) = self.members.get_mut(&user) else {
            // An untracked event could be an update for a person already here.
            if present && !at_capacity {
                self.members.insert(user, Member { name, flags, present, private_device: None });
            }
            return;
        };

        if present && name.is_some() { member.name = name; }
        let mut actions = [None; 6];
        if present != member.present {
            actions[0] = Some(transition);
            member.present = present;
            member.flags = flags;
        } else if present {
            let [self_muted, self_deafened] = member.flags.self_mute.changes(flags.self_mute);
            actions = [
                observed_change(&mut member.flags.muted, flags.muted, Action::Muted),
                observed_change(&mut member.flags.deafened, flags.deafened, Action::Deafened),
                observed_change(&mut member.flags.video, flags.video, Action::Video),
                observed_change(&mut member.flags.stream, flags.stream, Action::Stream),
                self_muted,
                self_deafened,
            ];
        }
        let name = member.name.clone();
        for action in actions.into_iter().flatten().filter(|action| filters.logs(*action)) {
            self.append(user, name.clone(), action, now);
        }
    }

    pub(crate) fn soundboard(&mut self, account: u64, room: Room, user: u64, sound: Option<NonZeroU64>, now: u64, filters: Filters) {
        let action = Action::Soundboard(sound);
        if room.guild.is_none() || self.room(Some(account)) != Some(room) || user == 0 || !filters.logs(action) {
            return;
        }
        let name = if user == account {
            Some("Toi".to_owned())
        } else {
            let Some(member) = self.members.get(&user).filter(|member| member.present) else { return };
            member.name.clone()
        };
        self.append(user, name, action, now);
    }

    fn append(&mut self, user: u64, name: Option<String>, action: Action, now: u64) {
        if self.entries.len() >= MAX_ENTRIES {
            self.entries.pop_front();
        }
        self.entries.push_back(Entry { at_ms: now, elapsed_ms: now.saturating_sub(self.started), user, name, action });
        self.revision = self.revision.wrapping_add(1);
    }

    pub(crate) fn retain_people(&mut self, keep: impl Fn(u64) -> bool) {
        self.invalidate_roster();
        self.members.retain(|&user, _| keep(user));
        let before = self.entries.len();
        self.entries.retain(|entry| keep(entry.user));
        if self.entries.len() != before {
            self.revision = self.revision.wrapping_add(1);
        }
    }

    pub(crate) fn revision(&self) -> u64 { self.revision }

    pub(crate) fn drop_sound_links(&mut self) {
        let mut changed = false;
        for entry in &mut self.entries {
            if matches!(entry.action, Action::Soundboard(Some(_))) {
                entry.action = Action::Soundboard(None);
                changed = true;
            }
        }
        if changed {
            self.revision = self.revision.wrapping_add(1);
        }
    }

    pub(crate) fn clear_entries(&mut self) {
        if !self.entries.is_empty() {
            self.entries.clear();
            self.revision = self.revision.wrapping_add(1);
        }
    }

    pub(crate) fn entries(&self) -> impl DoubleEndedIterator<Item = &Entry> {
        self.entries.iter()
    }
}

fn observed_change(previous: &mut Option<bool>, next: Option<bool>, action: fn(bool) -> Action) -> Option<Action> {
    let next = next?;
    let old = previous.replace(next)?;
    (old != next).then(|| action(next))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: Room = Room { channel: 100, guild: Some(11) };
    const SECOND: Room = Room { channel: 200, guild: Some(11) };
    const FILTERS: Filters = Filters { join_leave: true, mute_deafen: true, video: true, stream: true, soundboard: true };

    fn joined() -> Journal {
        let mut journal = Journal::default();
        journal.set_account(Some(1));
        journal.ready(1, 123);
        journal.own_state(1, 123, Location::Joined(ROOM), 1_000, false);
        journal
    }

    #[test]
    fn a_confirmed_room_matches_the_exact_displayed_channel_when_the_host_omits_the_guild() {
        assert!(ROOM.matches_displayed(Some(ROOM.channel), None));
        assert!(ROOM.matches_displayed(Some(ROOM.channel), ROOM.guild));
        assert!(!ROOM.matches_displayed(Some(ROOM.channel), Some(22)));
        assert!(!ROOM.matches_displayed(Some(SECOND.channel), ROOM.guild));
        assert!(!ROOM.matches_displayed(None, ROOM.guild));

        let private = Room { channel: 10, guild: None };
        assert!(private.matches_displayed(Some(10), None));
        assert!(!private.matches_displayed(Some(10), ROOM.guild));
    }

    #[test]
    fn clearing_displayed_events_keeps_the_call_clock_and_known_mute_and_peer_states() {
        let mut journal = joined();
        let scope = Location::Joined(ROOM);
        let open = SelfMuteFlags { muted: Some(false), deafened: Some(false) };
        let muted = SelfMuteFlags { muted: Some(true), ..open };
        journal.observe_own_mute(1, 123, ROOM, open, 1_100, FILTERS);
        journal.observe(2, scope, Flags::default(), Some("Camille".into()), 1_150, FILTERS);
        journal.observe_own_mute(1, 123, ROOM, muted, 1_200, FILTERS);
        let before = journal.revision();
        journal.clear_entries();
        assert!(journal.entries().next().is_none());
        assert_ne!(journal.revision(), before);
        assert_eq!(journal.room(Some(1)), Some(ROOM));

        journal.observe_own_mute(1, 123, ROOM, muted, 1_250, FILTERS);
        journal.observe_own_mute(1, 123, ROOM, open, 1_300, FILTERS);
        journal.observe(2, Location::Left(ROOM.guild), Flags::default(), None, 1_400, FILTERS);
        let entries: Vec<_> = journal.entries().map(|row| (row.action, row.elapsed_ms, row.name.as_deref())).collect();
        assert_eq!(entries, [(Action::SelfMuted(false), 300, Some("Toi")), (Action::Left, 400, Some("Camille"))]);
    }

    #[test]
    fn a_private_roster_records_first_later_arrivals_and_only_same_device_departures() {
        let room = Room { channel: 10, guild: None };
        let joined = Location::Joined(room);
        let mut journal = Journal::default();
        journal.set_account(Some(1));
        journal.ready(1, 123);
        journal.own_state(1, 123, joined, 1_000, false);
        journal.seed_private_roster(1, room, 123, [(2, 20, Flags::default(), Some("Camille".into()))].into_iter());
        journal.observe_private(2, 20, joined, Flags::default(), None, 1_100, FILTERS);
        journal.observe_private(3, 30, joined, Flags::default(), Some("Morgan".into()), 1_200, FILTERS);
        journal.observe_private(3, 31, Location::Left(None), Flags::default(), None, 1_300, FILTERS);
        journal.observe_private(3, 30, Location::Left(None), Flags::default(), None, 1_400, FILTERS);
        journal.observe_private(3, 31, joined, Flags::default(), Some("Morgan".into()), 1_500, FILTERS);
        assert_eq!(journal.entries().map(|event| (event.user, event.action, event.elapsed_ms)).collect::<Vec<_>>(), [
            (3, Action::Joined, 200), (3, Action::Left, 400), (3, Action::Joined, 500)
        ]);
        journal.end_private_call(1, 11, 1_600);
        assert_eq!(journal.room(Some(1)), Some(room));
        journal.end_private_call(1, room.channel, 1_700);
        assert!(journal.room(Some(1)).is_none());
        assert_eq!(journal.entries().count(), 0);
    }

    #[test]
    fn private_baselines_are_cleared_on_recipient_or_room_uncertainty() {
        let room = Room { channel: 10, guild: None };
        let joined = Location::Joined(room);
        let mut journal = Journal::default();
        journal.set_account(Some(1));
        journal.ready(1, 123);
        journal.own_state(1, 123, joined, 1_000, false);
        journal.seed_private_roster(1, room, 123, [(2, 20, Flags::default(), None)].into_iter());
        journal.retain_private_baselines(|id| id != 2);
        assert!(!journal.roster_confirmed());
        journal.observe_private(2, 20, joined, Flags::default(), None, 1_100, FILTERS);
        journal.reset_private_observations();
        journal.observe_private(2, 20, Location::Left(None), Flags::default(), None, 1_200, FILTERS);
        assert_eq!(journal.entries().count(), 0);
    }

    #[test]
    fn a_complete_roster_seeds_occupants_and_records_only_subsequent_first_arrivals() {
        let mut journal = joined();
        let location = Location::Joined(ROOM);
        journal.seed_roster(1, ROOM, 123, [(2, Flags::default(), Some("Camille".into()))].into_iter());
        assert!(journal.roster_confirmed());
        journal.observe_individual(2, location, Flags::default(), None, 1_100, FILTERS);
        journal.observe(3, location, Flags::default(), None, 1_200, FILTERS);
        journal.observe_individual(3, location, Flags::default(), None, 1_300, FILTERS);
        journal.observe_individual(4, location, Flags::default(), Some("Morgan".into()), 1_400, FILTERS);
        journal.observe_individual(4, location, Flags::default(), None, 1_500, FILTERS);
        journal.observe_individual(1, location, Flags::default(), None, 1_600, FILTERS);
        journal.observe_individual(5, Location::Joined(SECOND), Flags::default(), None, 1_700, FILTERS);
        let entries: Vec<_> = journal.entries().collect();
        assert_eq!(entries.len(), 1);
        assert_eq!((entries[0].user, entries[0].name.as_deref(), entries[0].action), (4, Some("Morgan"), Action::Joined));
        assert_eq!(entries[0].elapsed_ms, 400);
    }

    #[test]
    fn arrival_proof_does_not_survive_scope_changes_or_weak_snapshots() {
        let mut journal = joined();
        let location = Location::Joined(ROOM);
        journal.seed_roster(1, ROOM, 123, std::iter::empty());
        journal.seed_roster(1, ROOM, 456, std::iter::empty());
        assert!(!journal.roster_confirmed());
        journal.observe_individual(2, location, Flags::default(), None, 1_100, FILTERS);
        journal.seed_roster(1, ROOM, 123, std::iter::empty());
        journal.retain_people(|_| true);
        assert!(!journal.roster_confirmed());
        journal.observe_individual(3, location, Flags::default(), None, 1_200, FILTERS);
        journal.seed_roster(1, ROOM, 123, std::iter::empty());
        journal.own_state(1, 123, Location::Joined(SECOND), 1_250, false);
        assert!(!journal.roster_confirmed());
        journal.observe_individual(4, Location::Joined(SECOND), Flags::default(), None, 1_300, FILTERS);
        assert_eq!(journal.entries().count(), 0);
    }

    #[test]
    fn joining_respects_the_filter_and_the_roster_storage_limit() {
        let mut journal = joined();
        let location = Location::Joined(ROOM);
        journal.seed_roster(1, ROOM, 123, std::iter::empty());
        let disabled = Filters { join_leave: false, ..FILTERS };
        journal.observe_individual(2, location, Flags::default(), None, 1_100, disabled);
        journal.observe_individual(2, location, Flags::default(), None, 1_200, FILTERS);
        assert_eq!(journal.entries().count(), 0);
        let limit = MAX_PARTICIPANTS as u64 + 2;
        journal.seed_roster(1, ROOM, 123, (2..limit).map(|id| (id, Flags::default(), None)));
        assert!(!journal.roster_confirmed());
        journal.observe_individual(limit, location, Flags::default(), None, 1_300, FILTERS);
        assert_eq!(journal.entries().count(), 0);
    }

    #[test]
    fn retaining_people_clears_their_names_events_and_mute_baselines() {
        let mut journal = joined();
        journal.observe(7, Location::Joined(ROOM), Flags::default(), Some("Camille".into()), 1_100, FILTERS);
        journal.observe(8, Location::Joined(ROOM), Flags::default(), Some("Morgan".into()), 1_110, FILTERS);
        journal.soundboard(1, ROOM, 1, NonZeroU64::new(1), 1_120, FILTERS);
        journal.soundboard(1, ROOM, 7, NonZeroU64::new(2), 1_130, FILTERS);
        journal.soundboard(1, ROOM, 8, NonZeroU64::new(3), 1_140, FILTERS);
        let last = journal.revision();
        journal.retain_people(|user| user != 7);
        journal.soundboard(1, ROOM, 7, NonZeroU64::new(2), 1_150, FILTERS);
        assert_ne!(journal.revision(), last);
        assert_eq!(journal.entries().map(|row| row.user).collect::<Vec<_>>(), [1, 8]);
    }

    #[test]
    fn logs_soundboard_only_for_the_active_account_and_confirmed_room() {
        let mut journal = joined();
        let start = journal.started;
        journal.observe(7, Location::Joined(ROOM), Flags::default(), Some("Camille".into()), start + 11, FILTERS);
        let sound = NonZeroU64::new(300);
        journal.soundboard(1, ROOM, 8, sound, start + 12, FILTERS);
        journal.soundboard(2, ROOM, 7, sound, start + 12, FILTERS);
        journal.soundboard(1, SECOND, 7, sound, start + 12, FILTERS);
        journal.soundboard(1, ROOM, 7, sound, start + 12, Filters { soundboard: false, ..FILTERS });
        assert!(journal.entries().next().is_none());
        journal.soundboard(1, ROOM, 7, sound, start + 13, FILTERS);
        journal.soundboard(1, ROOM, 1, None, start + 14, FILTERS);
        assert_eq!(
            journal.entries().map(|entry| (entry.elapsed_ms, entry.user, entry.name.as_deref(), entry.action)).collect::<Vec<_>>(),
            [
                (13, 7, Some("Camille"), Action::Soundboard(sound)),
                (14, 1, Some("Toi"), Action::Soundboard(None)),
            ]
        );
        journal.observe(7, Location::Left(ROOM.guild), Flags::default(), None, start + 15, FILTERS);
        journal.soundboard(1, ROOM, 7, sound, start + 16, FILTERS);
        assert_eq!(journal.entries().next_back().map(|entry| entry.action), Some(Action::Left));
        journal.set_account(Some(2));
        journal.soundboard(1, ROOM, 1, sound, start + 17, FILTERS);
        assert!(journal.entries().next().is_none());
    }

    #[test]
    fn soundboard_entries_share_the_existing_bounded_log() {
        let mut journal = joined();
        let first = journal.started + 100;
        for time in 0..MAX_ENTRIES as u64 + 10 {
            journal.soundboard(1, ROOM, 1, NonZeroU64::new(10 + time), first + time, FILTERS);
        }
        assert_eq!(journal.entries().count(), MAX_ENTRIES);
        assert_eq!(journal.entries().next().unwrap().action, Action::Soundboard(NonZeroU64::new(20)));
        assert_eq!(journal.entries().next_back().unwrap().action, Action::Soundboard(NonZeroU64::new(67)));
        assert_eq!(journal.entries().next_back().unwrap().elapsed_ms - journal.entries().next().unwrap().elapsed_ms, 47);
    }

    fn actions(journal: &Journal) -> Vec<Action> {
        journal.entries().map(|entry| entry.action).collect()
    }

    #[test]
    fn requires_both_account_and_matching_device() {
        let mut journal = Journal::default();
        journal.set_account(Some(1));
        journal.ready(2, 123);
        journal.own_state(1, 123, Location::Joined(ROOM), 0, true);
        assert_eq!(journal.room(Some(1)), None);
        journal.ready(1, 20);
        journal.own_state(1, 123, Location::Joined(ROOM), 0, true);
        assert_eq!(journal.room(Some(1)), None);
        journal.own_state(1, 20, Location::Joined(ROOM), 0, true);
        assert_eq!(journal.room(Some(1)), Some(ROOM));
        assert_eq!(journal.room(Some(2)), None);
        journal.own_state(1, 20, Location::Left(None), 0, true);
        assert_eq!(journal.room(Some(1)), Some(ROOM));
    }

    #[test]
    fn own_arrival_records_only_the_first_verified_observation_in_a_call() {
        let mut journal = Journal::default();
        journal.set_account(Some(1));
        journal.ready(1, 123);
        journal.own_state(2, 123, Location::Joined(ROOM), 1_000, true);
        journal.own_state(1, 999, Location::Joined(ROOM), 1_050, true);
        assert!(actions(&journal).is_empty());

        journal.own_state(1, 123, Location::Joined(ROOM), 1_100, true);
        let entry = journal.entries().next().unwrap();
        assert_eq!((entry.elapsed_ms, entry.user, entry.name.as_deref()), (0, 1, Some("Toi")));
        journal.own_state(1, 123, Location::Joined(ROOM), 1_200, true);
        assert_eq!(actions(&journal), [Action::Joined]);

        journal.own_state(1, 123, Location::Joined(SECOND), 2_000, true);
        assert!(actions(&journal).is_empty());
        journal.own_state(1, 123, Location::Left(SECOND.guild), 3_000, true);
        journal.own_state(1, 123, Location::Joined(SECOND), 4_000, true);
        assert_eq!(actions(&journal), [Action::Joined]);
    }

    #[test]
    fn changing_the_switch_never_backfills_an_arrival_and_reconnect_requires_a_new_match() {
        let mut journal = joined();
        journal.own_state(1, 123, Location::Joined(ROOM), 2_000, true);
        assert!(actions(&journal).is_empty());

        journal.ready(1, 456);
        journal.own_state(1, 123, Location::Joined(ROOM), 3_000, true);
        assert!(actions(&journal).is_empty());
        assert_eq!(journal.room(Some(1)), None);

        journal.own_state(1, 456, Location::Joined(ROOM), 4_000, true);
        assert_eq!(actions(&journal), [Action::Joined]);
        journal.set_account(Some(2));
        assert!(actions(&journal).is_empty());
    }

    #[test]
    fn seeds_silently_then_records_real_changes_and_rejoins() {
        let mut journal = joined();
        let revision = journal.revision();
        let flags = Flags { deafened: Some(false), stream: Some(false), ..Flags::default() };
        journal.observe(2, Location::Joined(ROOM), flags, Some("Test".into()), 1_100, FILTERS);
        assert!(actions(&journal).is_empty());
        assert!(journal.observes(2, Location::Left(ROOM.guild)));
        assert!(!journal.observes(3, Location::Left(ROOM.guild)));
        journal.observe(2, Location::Joined(ROOM), Flags { deafened: Some(true), stream: Some(true), ..flags }, None, 1_300, FILTERS);
        journal.observe(2, Location::Joined(ROOM), Flags { deafened: Some(true), stream: Some(true), ..flags }, None, 1_350, FILTERS);
        journal.observe(2, Location::Left(ROOM.guild), Flags::default(), None, 1_400, FILTERS);
        journal.observe(2, Location::Joined(ROOM), flags, None, 1_500, FILTERS);
        assert_eq!(actions(&journal), [Action::Deafened(true), Action::Stream(true), Action::Left, Action::Joined]);
        let first = journal.entries().next().unwrap();
        assert_eq!((first.elapsed_ms, first.user, first.name.as_deref()), (300, 2, Some("Test")));
        assert_eq!(journal.revision(), revision + 4);
    }

    #[test]
    fn keeps_the_observed_wall_time_when_the_clock_moves_backwards() {
        let mut journal = joined();
        let in_room = Location::Joined(ROOM);
        journal.observe(2, in_room, Flags::default(), None, 1_100, FILTERS);
        journal.observe(2, Location::Left(ROOM.guild), Flags::default(), None, 750, FILTERS);
        let entry = journal.entries().next().unwrap();
        assert_eq!((entry.at_ms, entry.elapsed_ms), (750, 0));
    }

    #[test]
    fn distinguishes_participant_mute_controls_from_server_changes() {
        let mut journal = joined();
        let room = Location::Joined(ROOM);
        let open = SelfMuteFlags { muted: Some(false), deafened: Some(false) };
        let baseline = Flags { muted: Some(false), deafened: Some(false), self_mute: open, ..Flags::default() };
        journal.observe(2, room, baseline, None, 1_100, FILTERS);
        journal.observe(2, room, Flags::default(), None, 1_110, FILTERS);
        journal.observe(2, Location::Joined(Room { channel: 900, guild: Some(12) }), baseline, None, 1_115, FILTERS);
        let muted = Flags {
            muted: Some(true),
            deafened: Some(true),
            self_mute: SelfMuteFlags { muted: Some(true), deafened: Some(true) },
            ..Flags::default()
        };
        journal.observe(2, room, muted, None, 1_125, FILTERS);
        journal.observe(2, room, muted, None, 1_130, FILTERS);
        journal.observe(2, room, baseline, None, 1_135, FILTERS);
        assert_eq!(actions(&journal), [
            Action::Muted(true), Action::Deafened(true), Action::SelfMuted(true), Action::SelfDeafened(true),
            Action::Muted(false), Action::Deafened(false), Action::SelfMuted(false), Action::SelfDeafened(false),
        ]);
    }

    #[test]
    fn self_mute_requires_the_exact_local_room_account_and_device() {
        let mut journal = joined();
        let open = SelfMuteFlags { muted: Some(false), deafened: Some(false) };
        let muted = SelfMuteFlags { muted: Some(true), deafened: Some(true) };
        journal.observe_own_mute(1, 123, ROOM, open, 1_100, FILTERS);
        journal.observe_own_mute(2, 123, ROOM, muted, 1_110, FILTERS);
        journal.observe_own_mute(1, 123, SECOND, muted, 1_120, FILTERS);
        journal.observe_own_mute(1, 456, ROOM, muted, 1_130, FILTERS);
        // The peer observation path is also used for guild batches and must reject local rows.
        journal.observe(1, Location::Joined(ROOM), Flags { self_mute: muted, ..Flags::default() }, None, 1_140, FILTERS);
        assert!(actions(&journal).is_empty());

        journal.observe_own_mute(1, 123, ROOM, SelfMuteFlags::default(), 1_150, FILTERS);
        journal.observe_own_mute(1, 123, ROOM, muted, 1_200, FILTERS);
        journal.observe_own_mute(1, 123, ROOM, muted, 1_300, FILTERS);
        let entries = journal.entries().map(|entry| (entry.elapsed_ms, entry.user, entry.name.as_deref(), entry.action)).collect::<Vec<_>>();
        assert_eq!(entries, [(200, 1, Some("Toi"), Action::SelfMuted(true)), (200, 1, Some("Toi"), Action::SelfDeafened(true))]);
    }

    #[test]
    fn self_mute_has_a_new_baseline_after_room_device_and_account_transitions() {
        let mut journal = joined();
        let open = SelfMuteFlags { muted: Some(false), deafened: Some(false) };
        let muted = SelfMuteFlags { muted: Some(true), deafened: Some(true) };
        journal.observe_own_mute(1, 123, ROOM, open, 1_110, FILTERS);

        journal.end_on_batch_transition(1, 123, Location::Joined(SECOND), 2_000);
        journal.observe_own_mute(1, 123, SECOND, muted, 2_010, FILTERS);
        journal.own_state(1, 123, Location::Joined(SECOND), 2_020, false);
        journal.observe_own_mute(1, 123, SECOND, muted, 2_020, FILTERS);
        assert!(actions(&journal).is_empty());
        journal.observe_own_mute(1, 123, SECOND, open, 2_030, FILTERS);
        assert_eq!(actions(&journal), [Action::SelfMuted(false), Action::SelfDeafened(false)]);

        journal.ready(1, 456);
        journal.own_state(1, 456, Location::Joined(SECOND), 3_000, false);
        journal.observe_own_mute(1, 456, SECOND, muted, 3_000, FILTERS);
        assert!(actions(&journal).is_empty());
        journal.own_state(1, 456, Location::Left(SECOND.guild), 3_100, false);
        journal.own_state(1, 456, Location::Joined(SECOND), 3_200, false);
        journal.observe_own_mute(1, 456, SECOND, open, 3_200, FILTERS);
        assert!(actions(&journal).is_empty());

        journal.set_account(Some(2));
        journal.ready(2, 789);
        journal.own_state(2, 789, Location::Joined(SECOND), 4_000, false);
        journal.observe_own_mute(2, 789, SECOND, muted, 4_000, FILTERS);
        assert!(actions(&journal).is_empty());
    }

    #[test]
    fn ignores_outside_events_and_absent_flags() {
        let mut journal = joined();
        let other_guild = Room { channel: 300, guild: Some(12) };
        for (location, flags) in [
            (Location::Joined(SECOND), Flags { muted: Some(false), ..Flags::default() }),
            (Location::Joined(ROOM), Flags { muted: Some(false), ..Flags::default() }),
            (Location::Joined(other_guild), Flags::default()),
            (Location::Left(None), Flags::default()),
            (Location::Joined(ROOM), Flags::default()),
            (Location::Joined(ROOM), Flags { muted: Some(true), ..Flags::default() }),
        ] {
            journal.observe(3, location, flags, None, 1_400, FILTERS);
        }
        assert_eq!(journal.members.len(), 1);
        assert_eq!(actions(&journal), [Action::Muted(true)]);
    }

    #[test]
    fn distinguishes_a_confirmed_move_out_from_a_disconnect_without_retaining_its_destination() {
        let mut journal = joined();
        let flags = Flags::default();
        let move_out = Location::Joined(SECOND);
        let disconnect = Location::Left(ROOM.guild);
        let foreign_guild = Location::Joined(Room { channel: 900, guild: Some(12) });

        assert!(!journal.observes(2, move_out));
        journal.observe(2, move_out, flags, None, 1_100, FILTERS);
        journal.observe(2, Location::Joined(ROOM), flags, Some("Camille".into()), 1_200, FILTERS);
        assert!(journal.observes(2, move_out));
        assert!(!journal.observes(2, foreign_guild));
        journal.observe(2, foreign_guild, flags, None, 1_300, FILTERS);
        assert!(actions(&journal).is_empty());

        journal.observe(2, move_out, flags, Some("Hors appel".into()), 1_400, FILTERS);
        assert!(!journal.observes(2, move_out));
        journal.observe(2, move_out, flags, None, 1_500, FILTERS);
        journal.observe(2, disconnect, flags, None, 1_600, FILTERS);
        journal.observe(2, Location::Joined(ROOM), flags, None, 1_700, FILTERS);
        journal.observe(2, disconnect, flags, None, 1_800, FILTERS);

        assert_eq!(actions(&journal), [Action::MovedOut, Action::Joined, Action::Left]);
        let Entry { elapsed_ms, user, name, .. } = journal.entries().next().unwrap();
        assert_eq!((*elapsed_ms, *user, name.as_deref()), (400, 2, Some("Camille")));
        assert_eq!(journal.room(Some(1)), Some(ROOM));
    }

    #[test]
    fn respects_the_join_leave_filter_and_does_not_infer_dm_moves() {
        let mut journal = joined();
        let flags = Flags::default();
        let disabled = Filters { join_leave: false, ..FILTERS };
        journal.observe(2, Location::Joined(ROOM), flags, None, 1_100, disabled);
        journal.observe(2, Location::Joined(SECOND), flags, None, 1_200, disabled);
        journal.observe(2, Location::Joined(SECOND), flags, None, 1_300, FILTERS);
        assert!(actions(&journal).is_empty());

        let dm = Room { channel: 10, guild: None };
        let other_dm = Room { channel: 20, guild: None };
        journal.own_state(1, 123, Location::Joined(dm), 2_000, false);
        journal.observe(2, Location::Joined(dm), flags, None, 2_100, FILTERS);
        journal.observe(2, Location::Joined(other_dm), flags, None, 2_200, FILTERS);
        assert_eq!(actions(&journal), [Action::Left]);
    }

    #[test]
    fn clears_history_on_room_account_and_device_change() {
        let mut journal = joined();
        journal.observe(2, Location::Joined(ROOM), Flags::default(), None, 1_100, FILTERS);
        journal.observe(2, Location::Left(ROOM.guild), Flags::default(), None, 1_200, FILTERS);
        assert_eq!(actions(&journal), [Action::Left]);
        journal.own_state(1, 123, Location::Joined(SECOND), 2_000, true);
        assert!(actions(&journal).is_empty());
        journal.ready(1, 456);
        assert_eq!(journal.room(Some(1)), None);
        journal.own_state(1, 456, Location::Joined(SECOND), 3_000, true);
        journal.set_account(Some(2));
        assert_eq!(journal.room(Some(2)), None);
        assert!(actions(&journal).is_empty());
    }

    #[test]
    fn a_batch_can_only_end_the_current_call_for_the_exact_account_and_device() {
        let mut journal = joined();
        let move_out = Location::Joined(SECOND);
        assert!(!journal.end_on_batch_transition(2, 123, move_out, 2_000));
        assert!(!journal.end_on_batch_transition(1, 456, move_out, 2_000));
        assert!(!journal.end_on_batch_transition(1, 123, Location::Joined(ROOM), 2_000));
        assert!(!journal.end_on_batch_transition(1, 123, Location::Left(Some(900)), 2_000));
        assert_eq!(journal.room(Some(1)), Some(ROOM));
        assert!(journal.end_on_batch_transition(1, 123, move_out, 2_000));
        assert_eq!(journal.room(Some(1)), None);
        assert!(!journal.end_on_batch_transition(1, 123, Location::Joined(SECOND), 2_001));
        assert!(actions(&journal).is_empty());
    }

    #[test]
    fn a_move_confirmed_by_a_batch_does_not_turn_into_an_arrival_on_the_single_update() {
        let mut journal = joined();
        assert!(journal.end_on_batch_transition(1, 123, Location::Joined(SECOND), 2_000));
        journal.own_state(1, 999, Location::Left(ROOM.guild), 2_100, true);
        journal.own_state(1, 123, Location::Joined(SECOND), 2_200, true);
        assert_eq!(journal.room(Some(1)), Some(SECOND));
        assert!(actions(&journal).is_empty());

        assert!(journal.end_on_batch_transition(1, 123, Location::Joined(ROOM), 3_000));
        journal.own_state(1, 123, Location::Left(ROOM.guild), 3_100, true);
        journal.own_state(1, 123, Location::Joined(ROOM), 3_200, true);
        assert_eq!(actions(&journal), [Action::Joined]);
    }

    #[test]
    fn bounds_both_roster_and_log_and_keeps_most_recent_entries() {
        let mut journal = joined();
        for user in 2..400 {
            journal.observe(user, Location::Joined(ROOM), Flags { video: Some(false), ..Flags::default() }, None, 1_001, FILTERS);
        }
        assert_eq!(journal.members.len(), MAX_PARTICIPANTS);
        for step in 1..100 {
            let flags = Flags { video: Some(step % 2 == 1), ..Flags::default() };
            journal.observe(2, Location::Joined(ROOM), flags, None, 1_000 + step, FILTERS);
        }
        assert_eq!(journal.entries().count(), MAX_ENTRIES);
        assert_eq!(journal.entries().next_back().unwrap().elapsed_ms, 99);
    }

    #[test]
    fn disabled_filters_do_not_create_retroactive_changes() {
        let mut journal = joined();
        let disabled = Filters { video: false, ..FILTERS };
        journal.observe(2, Location::Joined(ROOM), Flags { video: Some(false), ..Flags::default() }, None, 1_001, disabled);
        journal.observe(2, Location::Joined(ROOM), Flags { video: Some(true), ..Flags::default() }, None, 1_002, disabled);
        journal.observe(2, Location::Joined(ROOM), Flags { video: Some(true), ..Flags::default() }, None, 1_003, FILTERS);
        assert!(actions(&journal).is_empty());
    }

    #[test]
    fn the_common_mute_filter_tracks_state_without_recording_while_disabled() {
        let mut journal = joined();
        let disabled = Filters { mute_deafen: false, ..FILTERS };
        let open = SelfMuteFlags { muted: Some(false), deafened: Some(false) };
        let muted = SelfMuteFlags { muted: Some(true), deafened: Some(true) };
        let room = Location::Joined(ROOM);
        journal.observe_own_mute(1, 123, ROOM, open, 1_010, disabled);
        journal.observe(2, room, Flags { self_mute: open, muted: Some(false), ..Flags::default() }, None, 1_010, disabled);
        journal.observe_own_mute(1, 123, ROOM, muted, 1_020, disabled);
        let changed = Flags { self_mute: muted, muted: Some(true), ..Flags::default() };
        journal.observe(2, room, changed, None, 1_020, disabled);
        journal.observe_own_mute(1, 123, ROOM, muted, 1_030, FILTERS);
        journal.observe(2, room, changed, None, 1_030, FILTERS);
        assert!(actions(&journal).is_empty());
    }
}
