/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

pub(crate) const MAX_ACTIVE: usize = 128;
pub(crate) const MAX_TOTALS: usize = 256;
pub(crate) const MAX_STORAGE_BYTES: usize = 12_288;
const MAX_TOTAL_MS: u64 = 10 * 366 * 24 * 60 * 60 * 1_000;
const MAX_CLOCK_GAP_MS: u64 = 120_000;
const JOIN_CONFIRMATION_MS: u64 = 15_000;

pub(crate) fn is_id(id: u64) -> bool {
    id > 1 << 40
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Room {
    pub(crate) channel: u64,
    pub(crate) guild: Option<u64>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Location {
    Joined(Room),
    Left(Option<u64>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Update {
    pub(crate) user: u64,
    pub(crate) device: Option<u64>,
    pub(crate) location: Location,
}

#[derive(Default)]
pub(crate) struct Totals(BTreeMap<u64, u64>);

impl Totals {
    pub(crate) fn from_pairs(owner: u64, pairs: impl IntoIterator<Item = (u64, u64)>) -> Option<Self> {
        let mut totals = BTreeMap::new();
        for (user, duration) in pairs {
            if !is_id(user) || user == owner || duration == 0 || duration > MAX_TOTAL_MS || totals.len() == MAX_TOTALS
                || totals.insert(user, duration).is_some()
            {
                return None;
            }
        }
        Some(Self(totals))
    }

    pub(crate) fn encode(&self) -> String {
        let mut output = String::from("{\"version\":1,\"totals\": [");
        for (index, (user, duration)) in self.0.iter().enumerate() {
            if index != 0 { output.push(','); }
            let _ = write!(output, "[\"{user}\",{duration}]");
        }
        output.push_str("]}");
        output
    }

    fn accrue(&mut self, user: u64, elapsed: u64) -> bool {
        if self.0.len() >= MAX_TOTALS && !self.0.contains_key(&user) { return false; }
        let duration = self.0.entry(user).or_default();
        let total = duration.saturating_add(elapsed).min(MAX_TOTAL_MS);
        let changed = *duration != total;
        *duration = total;
        changed
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Call {
    room: Room,
    device: u64,
}

struct JoinRequest {
    channel: u64,
    selected_at: u64,
}

pub(crate) struct Tracker {
    owner: Option<u64>,
    gateway_device: Option<u64>,
    call: Option<Call>,
    pending: Option<JoinRequest>,
    last: Option<u64>,
    present: BTreeSet<u64>,
    totals: Totals,
    dirty: bool,
}

impl Tracker {
    pub(crate) fn new(owner: Option<u64>, totals: Totals) -> Self {
        Self {
            owner, gateway_device: None, call: None, pending: None, last: None,
            present: BTreeSet::new(), totals, dirty: false,
        }
    }

    pub(crate) fn owner(&self) -> Option<u64> { self.owner }

    pub(crate) fn room(&self) -> Option<Room> { self.call.map(|call| call.room) }

    pub(crate) fn ready(&mut self, owner: u64, device: u64) {
        if self.owner == Some(owner) && self.gateway_device != Some(device) {
            self.gateway_device = Some(device);
            self.call = None;
            self.pending = None;
            self.last = None;
            self.present.clear();
        }
    }

    #[cfg(any(test, feature = "local-voice-intent"))]
    pub(crate) fn requested_join(&mut self, owner: u64, channel: u64, now: u64) {
        if self.owner != Some(owner) || !is_id(channel) {
            return;
        }
        self.pending = self.call.is_none_or(|call| call.room.channel != channel)
            .then_some(JoinRequest { channel, selected_at: now });
    }

    pub(crate) fn advance(&mut self, now: u64) {
        let Some(previous) = self.last.replace(now) else { return };
        let Some(elapsed) = now.checked_sub(previous).filter(|elapsed| *elapsed > 0 && *elapsed <= MAX_CLOCK_GAP_MS) else { return };
        for &user in &self.present {
            self.dirty |= self.totals.accrue(user, elapsed);
        }
    }

    pub(crate) fn observe(&mut self, now: u64, updates: &[Update]) {
        self.advance(now);
        let Some(owner) = self.owner else { return };
        let mut own_updates = updates.iter().filter(|update| update.user == owner);
        if let Some(first) = own_updates.next() {
            if own_updates.any(|update| update != first) {
                return;
            }
            self.observe_own(now, first);
        }
        let Some(Call { room, .. }) = self.call else { return };
        for update in updates.iter().filter(|update| is_id(update.user) && update.user != owner) {
            match update.location {
                Location::Joined(next) if next == room => {
                    if self.present.len() < MAX_ACTIVE { self.present.insert(update.user); }
                }
                Location::Joined(next) if next.guild == room.guild => { self.present.remove(&update.user); }
                Location::Left(guild) if guild == room.guild => { self.present.remove(&update.user); }
                _ => {}
            }
        }
    }

    pub(crate) fn seed_guild_roster(&mut self, now: u64, owner: u64, room: Room, device: u64, present: BTreeSet<u64>) {
        if self.owner != Some(owner) || room.guild.is_none() || present.len() > MAX_ACTIVE
            || present.contains(&owner) || present.iter().any(|&user| !is_id(user))
        {
            return;
        }
        let witnessed = Call { room, device };
        if self.call.is_none() {
            self.observe_own(now, &Update { user: owner, device: Some(device), location: Location::Joined(room) });
        }
        if self.call != Some(witnessed) {
            return;
        }
        self.advance(now);
        self.present = present;
    }

    pub(crate) fn end_guild_call(&mut self, owner: u64, guild: u64, now: u64) {
        if self.owner == Some(owner) && self.call.is_some_and(|call| call.room.guild == Some(guild)) {
            self.advance(now);
            self.call = None;
            self.pending = None;
            self.present.clear();
        }
    }

    fn observe_own(&mut self, now: u64, update: &Update) {
        let Some(device) = update.device else { return };
        self.pending = self.pending.take().filter(|pending| {
            now.checked_sub(pending.selected_at).is_some_and(|age| age <= JOIN_CONFIRMATION_MS)
        });
        let matched_call = self.call.filter(|call| call.device == device);
        let next = match update.location {
            Location::Joined(room) => {
                let call = Call { room, device };
                if matched_call == Some(call) {
                    return;
                }
                let from_gateway = self.gateway_device == Some(device)
                    && (self.call.is_none() || matched_call.is_some());
                if from_gateway || self.pending.as_ref().is_some_and(|request| request.channel == room.channel) {
                    Some(call)
                } else if matched_call.is_some() {
                    // This device moved, but the new room was not selected in this client.
                    None
                } else {
                    return;
                }
            }
            Location::Left(guild) if matched_call.is_some_and(|call| call.room.guild == guild) => None,
            Location::Left(_) => return,
        };
        self.call = next;
        self.pending = None;
        self.present.clear();
    }

    pub(crate) fn seconds(&self, owner: u64, user: u64) -> u64 {
        if self.owner != Some(owner) || owner == user { return 0; }
        self.totals.0.get(&user).copied().unwrap_or_default() / 1_000
    }

    pub(crate) fn preview_seconds(&self, owner: u64, user: u64, now: u64) -> u64 {
        if self.owner != Some(owner) || owner == user {
            return 0;
        }
        let stored = self.totals.0.get(&user).copied().unwrap_or_default();
        let can_accrue = stored > 0 || self.totals.0.len() < MAX_TOTALS;
        let live = if can_accrue && self.present.contains(&user) {
            self.last.and_then(|previous| now.checked_sub(previous))
                .filter(|&elapsed| elapsed <= MAX_CLOCK_GAP_MS).unwrap_or_default()
        } else {
            0
        };
        stored.saturating_add(live).min(MAX_TOTAL_MS) / 1_000
    }

    pub(crate) fn saved_value(&self) -> Option<(u64, String)> {
        self.owner.filter(|_| self.dirty).map(|owner| (owner, self.totals.encode()))
    }

    pub(crate) fn mark_saved(&mut self) { self.dirty = false; }
}

pub(crate) fn format_seconds(seconds: u64) -> String {
    let hours = seconds / 3_600;
    let minutes = (seconds % 3_600) / 60;
    let rest = seconds % 60;
    if hours > 0 { format!("{hours} h {minutes} min {rest} s") }
    else if minutes > 0 { format!("{minutes} min {rest} s") }
    else { format!("{rest} s") }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: u64 = 123456789012345678;
    const PEER: u64 = 223456789012345678;
    const OTHER: u64 = 323456789012345678;
    const DEVICE: u64 = 1;
    const HERE: Room = Room { channel: 423456789012345678, guild: Some(723456789012345678) };
    const NEXT: Room = Room { channel: 523456789012345678, guild: HERE.guild };

    fn update(user: u64, device: Option<u64>, location: Location) -> Update {
        Update { user, device, location }
    }

    #[test]
    fn a_verified_guild_roster_begins_at_observation_and_replaces_absent_peers() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        stats.ready(OWNER, DEVICE);
        stats.advance(1_000);
        stats.seed_guild_roster(4_000, OWNER, HERE, DEVICE, BTreeSet::from([PEER]));
        assert!(stats.room() == Some(HERE));
        assert_eq!(stats.preview_seconds(OWNER, PEER, 5_000), 1);
        stats.seed_guild_roster(6_000, OWNER, HERE, DEVICE, BTreeSet::from([OTHER]));
        stats.advance(8_000);
        assert_eq!(stats.seconds(OWNER, PEER), 2);
        assert_eq!(stats.seconds(OWNER, OTHER), 2);
    }

    #[test]
    fn snapshots_and_guild_removals_cannot_change_another_call_or_account() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        stats.ready(OWNER, DEVICE);
        stats.seed_guild_roster(1_000, OWNER, HERE, DEVICE + 1, BTreeSet::from([PEER]));
        stats.seed_guild_roster(1_000, OTHER, HERE, DEVICE, BTreeSet::from([PEER]));
        assert!(stats.room().is_none());
        stats.seed_guild_roster(1_000, OWNER, HERE, DEVICE, BTreeSet::from([PEER]));
        stats.seed_guild_roster(2_000, OWNER, NEXT, DEVICE, BTreeSet::from([OTHER]));
        stats.seed_guild_roster(3_000, OWNER, HERE, DEVICE + 1, BTreeSet::from([OTHER]));
        stats.end_guild_call(OWNER, HERE.guild.unwrap() + 1, 4_000);
        stats.end_guild_call(OTHER, HERE.guild.unwrap(), 5_000);
        assert!(stats.room() == Some(HERE));
        stats.end_guild_call(OWNER, HERE.guild.unwrap(), 6_000);
        assert!(stats.room().is_none());
        stats.advance(8_000);
        assert_eq!(stats.seconds(OWNER, PEER), 5);
        assert_eq!(stats.seconds(OWNER, OTHER), 0);
    }

    #[test]
    fn an_explicit_local_join_can_confirm_a_snapshot_with_a_distinct_device() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        stats.ready(OWNER, DEVICE);
        stats.requested_join(OWNER, HERE.channel, 1_000);
        stats.seed_guild_roster(2_000, OWNER, NEXT, DEVICE + 1, BTreeSet::from([PEER]));
        assert!(stats.room().is_none());
        stats.seed_guild_roster(3_000, OWNER, HERE, DEVICE + 1, BTreeSet::from([PEER]));
        assert!(stats.room() == Some(HERE));
        stats.advance(5_000);
        assert_eq!(stats.seconds(OWNER, PEER), 2);
    }

    #[test]
    fn batch_uses_its_verified_own_room_first_and_duplicates_keep_elapsed_time() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        stats.ready(OWNER, DEVICE);
        let join = update(PEER, None, Location::Joined(HERE));
        stats.observe(1_000, &[join, update(OWNER, Some(DEVICE), Location::Joined(HERE)), join]);
        stats.observe(2_500, &[join]);
        stats.observe(4_000, &[update(PEER, None, Location::Left(HERE.guild)), update(PEER, None, Location::Left(HERE.guild))]);
        stats.advance(40_000);
        assert_eq!(stats.seconds(OWNER, PEER), 3);
        assert_eq!(stats.seconds(OWNER, OWNER), 0);
    }

    #[test]
    fn requires_same_own_device_room_and_guild() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        stats.ready(OTHER, DEVICE);
        let own = update(OWNER, Some(DEVICE), Location::Joined(HERE));
        let join = update(PEER, None, Location::Joined(HERE));
        stats.observe(1_000, &[own, join]);
        stats.ready(OWNER, DEVICE);
        stats.observe(2_000, &[update(OWNER, Some(2), Location::Joined(HERE)), join]);
        stats.advance(3_000);
        assert_eq!(stats.seconds(OWNER, PEER), 0);
        stats.observe(4_000, &[own, join]);
        stats.observe(5_000, &[update(OWNER, Some(2), Location::Left(HERE.guild)), update(PEER, None, Location::Left(None))]);
        stats.observe(6_000, &[update(OWNER, Some(DEVICE), Location::Joined(NEXT)), join]);
        stats.observe(7_000, &[update(OTHER, None, Location::Joined(NEXT))]);
        stats.advance(8_000);
        assert_eq!(stats.seconds(OWNER, PEER), 2);
        assert_eq!(stats.seconds(OWNER, OTHER), 1);
        stats.ready(OWNER, 2);
        stats.advance(10_000);
        assert_eq!(stats.seconds(OWNER, OTHER), 1);
        assert_eq!(stats.seconds(OTHER, PEER), 0);
    }

    #[test]
    fn skips_negative_time_and_long_unobserved_wall_clock_gaps() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        stats.ready(OWNER, DEVICE);
        stats.observe(5_000, &[update(OWNER, Some(DEVICE), Location::Joined(HERE)), update(PEER, None, Location::Joined(HERE))]);
        stats.advance(6_500);
        stats.advance(3_000);
        stats.advance(4_500);
        stats.advance(1_000_000);
        stats.advance(1_000_500);
        assert_eq!(stats.seconds(OWNER, PEER), 3);
    }

    #[test]
    fn bounds_and_scopes_persisted_totals() {
        assert!(Totals::from_pairs(OWNER, [(PEER, 1_000), (PEER, 2_000)]).is_none());
        assert!(Totals::from_pairs(OWNER, [(OWNER, 1_000)]).is_none());
        assert!(Totals::from_pairs(OWNER, [(PEER, MAX_TOTAL_MS + 1)]).is_none());
        assert!(Totals::from_pairs(OWNER, (PEER..).take(MAX_TOTALS + 1).map(|id| (id, 1))).is_none());
        let values = Totals::from_pairs(OWNER, (PEER..).take(MAX_TOTALS).map(|id| (id, MAX_TOTAL_MS))).unwrap();
        assert!(values.encode().len() < MAX_STORAGE_BYTES);
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        stats.ready(OWNER, DEVICE);
        stats.observe(1_000, &[update(OWNER, Some(DEVICE), Location::Joined(HERE)), update(PEER, None, Location::Joined(HERE))]);
        stats.advance(2_750);
        assert_eq!(stats.owner(), Some(OWNER));
        let (owner, encoded) = stats.saved_value().unwrap();
        assert_eq!(owner, OWNER);
        assert_eq!(encoded, format!("{{\"version\":1,\"totals\": [[\"{PEER}\",1750]]}}"));
        assert_eq!(stats.seconds(OTHER, PEER), 0);
        stats.mark_saved();
        assert!(stats.saved_value().is_none());
        assert_eq!(format_seconds(3_662), "1 h 1 min 2 s");
    }

    #[test]
    fn a_new_account_loads_its_own_totals_and_waits_for_its_own_device() {
        let previous = Tracker::new(Some(OWNER), Totals::from_pairs(OWNER, [(PEER, 12_000)]).unwrap());
        assert_eq!(previous.seconds(OWNER, PEER), 12);
        let mut current = Tracker::new(Some(OTHER), Totals::from_pairs(OTHER, [(PEER, 5_000)]).unwrap());
        current.ready(OWNER, DEVICE);
        current.observe(1_000, &[update(OTHER, Some(DEVICE), Location::Joined(HERE)), update(PEER, None, Location::Joined(HERE))]);
        current.advance(4_000);
        assert_eq!(current.owner(), Some(OTHER));
        assert_eq!(current.seconds(OTHER, PEER), 5);
        assert_eq!(current.seconds(OWNER, PEER), 0);
        assert!(current.saved_value().is_none());
    }

    #[test]
    fn a_local_selection_confirms_only_the_owners_voice_session_in_the_selected_room() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        stats.ready(OWNER, DEVICE);
        let voice = 42;
        let join_peer = update(PEER, None, Location::Joined(HERE));
        let join_owner = update(OWNER, Some(voice), Location::Joined(HERE));
        stats.observe(1_000, &[join_owner, join_peer]);
        stats.requested_join(OTHER, HERE.channel, 1_500);
        stats.observe(2_000, &[join_owner, join_peer]);
        stats.requested_join(OWNER, HERE.channel, 2_500);
        stats.observe(3_000, &[
            update(OWNER, Some(voice), Location::Joined(NEXT)),
            update(OTHER, Some(voice), Location::Joined(HERE)),
            join_peer,
        ]);
        assert_eq!(stats.preview_seconds(OWNER, PEER, 4_000), 0);

        stats.observe(4_000, &[join_peer, join_owner, join_owner]);
        stats.observe(5_000, &[
            update(OWNER, Some(DEVICE), Location::Joined(NEXT)),
            update(OWNER, Some(voice), Location::Joined(HERE)),
        ]);
        stats.observe(6_000, &[update(OWNER, Some(DEVICE), Location::Left(HERE.guild))]);
        assert_eq!(stats.seconds(OWNER, PEER), 2);
        stats.observe(7_000, &[update(OWNER, Some(voice), Location::Left(HERE.guild))]);
        stats.observe(8_000, &[join_owner, join_peer]);
        stats.advance(10_000);
        assert_eq!(stats.seconds(OWNER, PEER), 3);
    }

    #[test]
    fn a_new_selection_replaces_the_old_one_and_cannot_replay_after_expiry_or_ready() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        let own_here = update(OWNER, Some(42), Location::Joined(HERE));
        let own_next = update(OWNER, Some(42), Location::Joined(NEXT));
        let peer_here = update(PEER, None, Location::Joined(HERE));
        let peer_next = update(PEER, None, Location::Joined(NEXT));

        stats.requested_join(OWNER, HERE.channel, 100);
        stats.requested_join(OWNER, NEXT.channel, 150);
        stats.observe(200, &[own_here, peer_here]); // replaced
        stats.observe(150 + JOIN_CONFIRMATION_MS + 1, &[own_next, peer_next]); // expired
        stats.requested_join(OWNER, HERE.channel, 17_000);
        stats.observe(16_999, &[own_here, peer_here]); // clock moved backward
        stats.requested_join(OWNER, HERE.channel, 18_000);
        stats.ready(OWNER, DEVICE);
        stats.observe(19_000, &[own_here, peer_here]); // stale before the new READY
        stats.requested_join(OWNER, HERE.channel, 19_500);
        stats.observe(20_000, &[own_here, own_next, peer_here]); // conflicting owner events
        assert_eq!(stats.preview_seconds(OWNER, PEER, 21_000), 0);

        stats.observe(21_000, &[own_here, peer_here]);
        stats.advance(22_000);
        assert_eq!(stats.seconds(OWNER, PEER), 1);
    }

    #[test]
    fn a_distinct_voice_session_requires_local_selection_each_time_it_moves() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        let own_here = update(OWNER, Some(42), Location::Joined(HERE));
        let own_next = update(OWNER, Some(42), Location::Joined(NEXT));
        let peer_here = update(PEER, None, Location::Joined(HERE));
        let peer_next = update(PEER, None, Location::Joined(NEXT));
        stats.requested_join(OWNER, HERE.channel, 100);
        stats.observe(200, &[own_here, peer_here]);
        stats.requested_join(OWNER, NEXT.channel, 1_000);
        stats.observe(1_200, &[own_here]); // old call still active during selection
        stats.observe(2_200, &[own_next, peer_next]);
        stats.observe(3_200, &[own_here, peer_here]); // external move ends the tracked call
        stats.advance(6_200);
        assert_eq!(stats.seconds(OWNER, PEER), 3);
    }

    #[test]
    fn a_pending_selection_is_revoked_on_departure_and_never_follows_the_tracker_to_another_account() {
        let mut stats = Tracker::new(Some(OWNER), Totals::default());
        let own_here = update(OWNER, Some(42), Location::Joined(HERE));
        let own_next = update(OWNER, Some(42), Location::Joined(NEXT));
        let peer_here = update(PEER, None, Location::Joined(HERE));
        let peer_next = update(PEER, None, Location::Joined(NEXT));
        stats.requested_join(OWNER, HERE.channel, 100);
        stats.observe(200, &[own_here, peer_here]);
        stats.requested_join(OWNER, NEXT.channel, 1_000);
        stats.observe(1_200, &[update(OWNER, Some(42), Location::Left(HERE.guild))]);
        stats.observe(2_200, &[own_next, peer_next]);
        assert_eq!(stats.preview_seconds(OWNER, PEER, 3_200), 1);

        let mut other = Tracker::new(Some(OTHER), Totals::default());
        other.requested_join(OWNER, NEXT.channel, 3_200);
        other.observe(4_200, &[update(OTHER, Some(42), Location::Joined(NEXT)), peer_next]);
        assert_eq!(other.preview_seconds(OTHER, PEER, 5_200), 0);
    }
}
