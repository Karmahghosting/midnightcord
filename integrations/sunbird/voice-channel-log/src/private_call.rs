/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet};

use crate::blocked_users::Scope;
use crate::journal::{Filters, Flags, Journal, Location, Room};
use crate::voice_batch::BatchValue;

const MAX_RECIPIENTS: usize = 32;
const MAX_PENDING: usize = 48;

pub(crate) fn channel(value: &impl BatchValue) -> Option<u64> {
    if value.field("guild_id").is_some_and(|guild| !guild.is_null()) { return None; }
    value.field("channel_id")?.id()
}

pub(crate) struct Roster<T> {
    pub(crate) own: T,
    pub(crate) peers: Vec<(u64, T)>,
}

pub(crate) fn roster<T: BatchValue>(event: &T, scope: Scope) -> Option<Roster<T>> {
    if scope.room.guild.is_some() || channel(event) != Some(scope.room.channel) { return None; }
    let rows = event.field("voice_states")?.array_items()?;
    if rows.len() > MAX_RECIPIENTS + 1 { return None; }
    let mut own = None;
    let mut peers = Vec::new();
    let mut seen = BTreeSet::new();
    for row in rows {
        let user = row.field("user_id")?.id()?;
        if channel(&row) != Some(scope.room.channel) || !seen.insert(user) { return None; }
        if user == scope.account { own = Some(row); }
        else { peers.push((user, row)); }
    }
    Some(Roster { own: own?, peers })
}

pub(crate) struct Peer {
    pub(crate) user: u64,
    pub(crate) device: u64,
    pub(crate) location: Location,
    pub(crate) flags: Flags,
}

pub(crate) enum Observation {
    Roster { device: u64, peers: Vec<Peer> },
    Peer { at: u64, peer: Peer, record: bool },
}

#[derive(Default)]
pub(crate) struct Pending {
    scope: Option<Scope>,
    ticket: Option<u64>,
    sequence: u64,
    observations: Vec<Observation>,
}

impl Pending {
    pub(crate) fn follow(&mut self, scope: Option<Scope>) {
        if self.scope != scope {
            self.scope = scope;
            self.invalidate();
        }
    }

    pub(crate) fn invalidate(&mut self) {
        self.observations.clear();
        self.ticket = None;
    }

    pub(crate) fn observes(&self, user: u64, room: Room) -> bool {
        self.observations.iter().any(|entry| match entry {
            Observation::Roster { peers, .. } => peers.iter().any(|peer| peer.user == user),
            Observation::Peer { peer, .. } => peer.user == user
                && matches!(peer.location, Location::Joined(joined) if joined == room),
        })
    }

    pub(crate) fn queue(&mut self, scope: Scope, entry: Observation) -> Result<Option<u64>, ()> {
        if self.scope != Some(scope) { return Err(()); }
        if self.observations.len() >= MAX_PENDING {
            self.invalidate();
            return Err(());
        }
        self.observations.push(entry);
        if self.ticket.is_some() { return Ok(None); }
        Ok(Some(self.schedule().ok_or(())?))
    }

    pub(crate) fn request(&self, ticket: u64) -> Option<Scope> {
        self.scope.filter(|_| self.ticket == Some(ticket))
    }

    pub(crate) fn silence_existing(&mut self) {
        for event in &mut self.observations {
            if let Observation::Peer { record, .. } = event {
                *record = false;
            }
        }
    }

    fn schedule(&mut self) -> Option<u64> {
        self.sequence = self.sequence.checked_add(1)?;
        self.ticket = Some(self.sequence);
        self.ticket
    }

    pub(crate) fn begin(&self, ticket: u64) -> Option<(Scope, usize)> {
        Some((self.request(ticket)?, self.observations.len()))
    }

    pub(crate) fn finish(&mut self, scope: Scope, ticket: u64, count: usize) -> Option<(Vec<Observation>, Option<u64>)> {
        if self.request(ticket) != Some(scope) || count > self.observations.len() { return None; }
        self.ticket = None;
        let observations = self.observations.drain(..count).collect();
        let next = if self.observations.is_empty() { None } else { self.schedule() };
        Some((observations, next))
    }
}

pub(crate) fn recipients<'a>(
    scope: Scope,
    rows: impl IntoIterator<Item = Option<(&'a str, &'a str, Option<&'a str>)>>,
    label: impl Fn(&str) -> Option<String>,
) -> Option<BTreeMap<u64, Option<String>>> {
    let mut rows = rows.into_iter();
    let (kind, id, _) = rows.next()??;
    if kind != "owner" || snowflake(id)? != scope.account { return None; }
    let mut members = BTreeMap::new();
    for row in rows {
        let (kind, id, name) = row?;
        let id = snowflake(id)?;
        if kind != "peer" || members.len() >= MAX_RECIPIENTS || members.insert(id, name.and_then(&label)).is_some() {
            return None;
        }
    }
    members.remove(&scope.account);
    (!members.is_empty()).then_some(members)
}

fn snowflake(value: &str) -> Option<u64> {
    if !(17..=20).contains(&value.len()) || value.starts_with('0') || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

pub(crate) fn apply(
    journal: &mut Journal,
    scope: Scope,
    events: Vec<Observation>,
    recipients: BTreeMap<u64, Option<String>>,
    filters: Filters,
    blocked_ready: bool,
    allows: impl Fn(u64) -> bool,
) {
    if scope.room.guild.is_some() || journal.room(Some(scope.account)) != Some(scope.room) { return; }
    journal.retain_private_baselines(|peer| recipients.contains_key(&peer) && allows(peer));
    for event in events {
        match event {
            Observation::Roster { device, peers } => {
                if !blocked_ready || peers.iter().any(|peer| !recipients.contains_key(&peer.user)) {
                    journal.reset_private_observations();
                    continue;
                }
                let occupants = peers.into_iter().filter(|peer| allows(peer.user))
                    .map(|peer| (peer.user, peer.device, peer.flags, recipients[&peer.user].clone()));
                journal.seed_private_roster(scope.account, scope.room, device, occupants);
            }
            Observation::Peer { at, peer, record } => {
                if let Some(name) = recipients.get(&peer.user).filter(|_| allows(peer.user)) {
                    let filters = if record { filters } else { Filters::default() };
                    journal.observe_private(peer.user, peer.device, peer.location, peer.flags, name.clone(), at, filters);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::Action;

    const OWNER: u64 = 123456789012345678;
    const MEMBER: u64 = 223456789012345678;
    const ROOM: Room = Room { channel: 423456789012345678, guild: None };
    const SCOPE: Scope = Scope { account: OWNER, room: ROOM };
    const FILTERS: Filters = Filters { join_leave: true, mute_deafen: true, video: true, stream: true, soundboard: true };

    fn observation() -> Observation {
        Observation::Peer { at: 1, record: true, peer: Peer { user: MEMBER, device: 12, location: Location::Joined(ROOM), flags: Flags::default() } }
    }

    #[test]
    fn async_confirmations_are_call_scoped_and_do_not_replay_after_returning_to_the_same_room() {
        let mut pending = Pending::default();
        pending.follow(Some(SCOPE));
        let first = pending.queue(SCOPE, observation()).unwrap().unwrap();
        assert_eq!(pending.queue(SCOPE, observation()), Ok(None));
        assert!(pending.observes(MEMBER, ROOM));
        pending.follow(None);
        pending.follow(Some(SCOPE));
        let second = pending.queue(SCOPE, observation()).unwrap().unwrap();
        assert_ne!(first, second);
        assert!(pending.finish(SCOPE, first, 1).is_none());
        assert_eq!(pending.finish(SCOPE, second, 1).unwrap().0.len(), 1);
        assert!(!pending.observes(MEMBER, ROOM));
    }

    #[test]
    fn a_full_queue_discards_uncertain_observations_instead_of_replaying_them() {
        let mut pending = Pending::default();
        pending.follow(Some(SCOPE));
        let first = pending.queue(SCOPE, observation()).unwrap().unwrap();
        for _ in 1..MAX_PENDING { assert_eq!(pending.queue(SCOPE, observation()), Ok(None)); }
        assert_eq!(pending.queue(SCOPE, observation()), Err(()));
        assert!(pending.finish(SCOPE, first, 1).is_none());
        assert!(!pending.observes(MEMBER, ROOM));
    }

    #[test]
    fn an_observation_received_during_a_cache_read_gets_its_own_confirmation() {
        let mut pending = Pending::default();
        pending.follow(Some(SCOPE));
        let first = pending.queue(SCOPE, observation()).unwrap().unwrap();
        let (_, count) = pending.begin(first).unwrap();
        assert_eq!(pending.queue(SCOPE, observation()), Ok(None));
        let (confirmed, next) = pending.finish(SCOPE, first, count).unwrap();
        assert_eq!(confirmed.len(), 1);
        assert_ne!(next, Some(first));
        assert!(pending.observes(MEMBER, ROOM));
        let second = next.unwrap();
        let (_, count) = pending.begin(second).unwrap();
        assert_eq!(pending.finish(SCOPE, second, count).unwrap().0.len(), 1);
    }

    #[test]
    fn clearing_mutes_pending_events_at_the_boundary_but_keeps_their_baselines() {
        let camera = |enabled| Flags { video: Some(enabled), ..Flags::default() };
        let observation = |enabled| Observation::Peer {
            at: 200, record: true, peer: Peer { user: MEMBER, device: 12, location: Location::Joined(ROOM), flags: camera(enabled) },
        };
        let mut journal = Journal::default();
        journal.set_account(Some(OWNER));
        journal.ready(OWNER, 10);
        journal.own_state(OWNER, 10, Location::Joined(ROOM), 100, true);
        journal.seed_private_roster(OWNER, ROOM, 10, [(MEMBER, 12, camera(false), None)].into_iter());

        let mut pending = Pending::default();
        pending.follow(Some(SCOPE));
        let first = pending.queue(SCOPE, observation(true)).unwrap().unwrap();
        let (_, count) = pending.begin(first).unwrap();
        journal.clear_entries();
        pending.silence_existing();
        assert_eq!(pending.queue(SCOPE, observation(false)), Ok(None));
        let (before, next) = pending.finish(SCOPE, first, count).unwrap();
        let recipients = || BTreeMap::from([(MEMBER, Some("Camille".into()))]);
        apply(&mut journal, SCOPE, before, recipients(), FILTERS, true, |_| true);
        assert!(journal.entries().next().is_none());
        let next = next.unwrap();
        let (_, count) = pending.begin(next).unwrap();
        let (after, _) = pending.finish(SCOPE, next, count).unwrap();
        apply(&mut journal, SCOPE, after, recipients(), FILTERS, true, |_| true);
        assert_eq!(journal.entries().map(|row| row.action).collect::<Vec<_>>(), [Action::Video(false)]);
    }

    #[test]
    fn the_private_cache_requires_an_exact_owner_and_unique_bounded_recipients() {
        let owner = OWNER.to_string();
        let member = MEMBER.to_string();
        let header = Some(("owner", owner.as_str(), None));
        let peer = Some(("peer", member.as_str(), Some("Camille")));
        let self_peer = Some(("peer", owner.as_str(), None));
        let label = |value: &str| Some(value.to_owned());
        assert_eq!(recipients(SCOPE, [header, peer, self_peer], label), Some(BTreeMap::from([(MEMBER, Some("Camille".into()))])));
        assert!(recipients(SCOPE, [Some(("owner", member.as_str(), None)), peer], label).is_none());
        assert!(recipients(SCOPE, [header, peer, peer], label).is_none());
        assert!(recipients(SCOPE, [header, None, peer], label).is_none());
        assert!(recipients(SCOPE, [header, self_peer], label).is_none());
        assert!(recipients(SCOPE, [header, Some(("peer", "+223456789012345678", None))], label).is_none());
    }

    #[test]
    fn a_private_journal_records_only_the_verified_permitted_recipients_with_local_names() {
        const FIRST: u64 = 323456789012345678;
        const BLOCKED: u64 = 523456789012345678;
        const FOREIGN: u64 = 623456789012345678;
        let peer = |user, at, flags| Observation::Peer {
            at, record: true, peer: Peer { user, flags, device: user, location: Location::Joined(ROOM) },
        };
        let mut journal = Journal::default();
        journal.set_account(Some(OWNER));
        journal.ready(OWNER, 10);
        journal.own_state(OWNER, 10, Location::Joined(ROOM), 100, false);
        let events = vec![
            Observation::Roster { device: 10, peers: vec![
                Peer { user: MEMBER, device: MEMBER, location: Location::Joined(ROOM), flags: Flags { video: Some(false), ..Flags::default() } },
            ] },
            peer(MEMBER, 200, Flags { video: Some(true), ..Flags::default() }),
            peer(FIRST, 300, Flags::default()),
            peer(BLOCKED, 400, Flags::default()),
            peer(FOREIGN, 500, Flags::default()),
        ];
        let recipients = BTreeMap::from([(MEMBER, Some("Camille".into())), (FIRST, Some("Morgan".into())), (BLOCKED, None)]);
        apply(&mut journal, SCOPE, events, recipients, FILTERS, true, |id| id != BLOCKED);
        assert_eq!(journal.entries().map(|row| (row.name.as_deref(), row.action)).collect::<Vec<_>>(), [
            (Some("Camille"), Action::Video(true)), (Some("Morgan"), Action::Joined),
        ]);
    }
}
