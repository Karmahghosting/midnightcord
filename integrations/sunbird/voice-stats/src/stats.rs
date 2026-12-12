/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

const MAX_ACTIVE: usize = 128;
pub(crate) const MAX_TOTALS: usize = 256;
pub(crate) const MAX_STORAGE_BYTES: usize = 12_288;
const MAX_TOTAL_MS: u64 = 10 * 366 * 24 * 60 * 60 * 1_000;
const MAX_CLOCK_GAP_MS: u64 = 120_000;

pub(crate) fn is_id(id: u64) -> bool {
    id > 1 << 40
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Room {
    pub(crate) channel: u64,
    pub(crate) guild: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) enum Location {
    Joined(Room),
    Left(Option<u64>),
}

#[derive(Clone, Copy)]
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

pub(crate) struct Tracker {
    owner: Option<u64>,
    device: Option<u64>,
    room: Option<Room>,
    last: Option<u64>,
    present: BTreeSet<u64>,
    totals: Totals,
    dirty: bool,
}

impl Tracker {
    pub(crate) fn new(owner: Option<u64>, totals: Totals) -> Self {
        Self { owner, device: None, room: None, last: None, present: BTreeSet::new(), totals, dirty: false }
    }

    pub(crate) fn owner(&self) -> Option<u64> { self.owner }

    pub(crate) fn ready(&mut self, owner: u64, device: u64) {
        if self.owner == Some(owner) && self.device != Some(device) {
            self.device = Some(device);
            self.room = None;
            self.last = None;
            self.present.clear();
        }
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
        for update in updates.iter().filter(|update| update.user == owner) {
            if self.device.is_none() || self.device != update.device { continue; }
            let next = match update.location {
                Location::Joined(room) => Some(room),
                Location::Left(guild) if self.room.is_some_and(|room| room.guild == guild) => None,
                Location::Left(_) => continue,
            };
            if self.room != next {
                self.room = next;
                self.present.clear();
            }
        }
        let Some(room) = self.room else { return };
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
}
