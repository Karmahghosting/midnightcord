/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use crate::stats::{MAX_ACTIVE, Room, is_id};

const MAX_GUILD_VOICE_STATES: usize = 512;

pub(crate) fn roster_room(
    active: Option<Room>,
    displayed_channel: Option<u64>,
    displayed_guild: Option<u64>,
    event_guild: u64,
) -> Option<Room> {
    if !is_id(event_guild) { return None; }
    if let Some(active) = active {
        return (active.guild == Some(event_guild)
            && (displayed_channel != Some(active.channel) || displayed_guild.is_none_or(|guild| guild == event_guild)))
            .then_some(active);
    }
    let channel = displayed_channel.filter(|&channel| is_id(channel))?;
    // A desktop place can omit the guild. The snapshot decoder and tracker must still
    // find our own current voice session in precisely this displayed channel.
    displayed_guild.is_none_or(|guild| guild == event_guild)
        .then_some(Room { channel, guild: Some(event_guild) })
}

pub(crate) trait RosterValue: Sized {
    fn field(&self, key: &str) -> Option<Self>;
    fn id(&self) -> Option<u64>;
    fn array(&self) -> Option<Vec<Self>>;
    fn is_null(&self) -> bool;
    fn is_false(&self) -> bool;
}

pub(crate) fn read_roster<T: RosterValue>(event: &T, owner: u64, displayed: Room) -> Option<(T, BTreeSet<u64>)> {
    let guild = displayed.guild.filter(|&guild| is_id(guild))?;
    if !is_id(owner) || !is_id(displayed.channel) || event.field("id").and_then(|id| id.id()) != Some(guild)
        || event.field("unavailable").is_some_and(|flag| !flag.is_null() && !flag.is_false())
    {
        return None;
    }

    let rows = event.field("voice_states")?.array()?;
    if rows.len() > MAX_GUILD_VOICE_STATES {
        return None;
    }

    let mut own = None;
    let mut seen = BTreeSet::new();
    let mut present = BTreeSet::new();
    for row in rows {
        let user = row.field("user_id")?.id().filter(|&id| is_id(id))?;
        let channel = row.field("channel_id")?.id().filter(|&id| is_id(id))?;
        if !seen.insert(user) || row.field("guild_id").is_some_and(|value| !value.is_null() && value.id() != Some(guild)) {
            return None;
        }
        if channel != displayed.channel {
            continue;
        }
        if user == owner {
            own = Some(row);
        } else if present.len() < MAX_ACTIVE {
            present.insert(user);
        } else {
            return None;
        }
    }
    Some((own?, present))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: u64 = 123456789012345678;
    const PEER: u64 = 223456789012345678;
    const OUTSIDE: u64 = 323456789012345678;
    const ROOM: Room = Room { channel: 423456789012345678, guild: Some(723456789012345678) };

    #[derive(Clone)]
    enum Value {
        Id(u64),
        Flag(bool),
        Null,
        Array(Vec<Self>),
        Object(Vec<(&'static str, Self)>),
    }

    impl RosterValue for Value {
        fn field(&self, key: &str) -> Option<Self> {
            let Self::Object(fields) = self else { return None };
            fields.iter().find(|(name, _)| *name == key).map(|(_, value)| value.clone())
        }
        fn id(&self) -> Option<u64> {
            match self { Self::Id(id) => Some(*id), _ => None }
        }
        fn array(&self) -> Option<Vec<Self>> {
            match self { Self::Array(rows) => Some(rows.clone()), _ => None }
        }
        fn is_null(&self) -> bool { matches!(self, Self::Null) }
        fn is_false(&self) -> bool { matches!(self, Self::Flag(false)) }
    }

    fn row(user: u64, channel: u64) -> Value {
        Value::Object(vec![("user_id", Value::Id(user)), ("channel_id", Value::Id(channel))])
    }

    fn snapshot(guild: u64, unavailable: bool, rows: Vec<Value>) -> Value {
        Value::Object(vec![("id", Value::Id(guild)), ("unavailable", Value::Flag(unavailable)), ("voice_states", Value::Array(rows))])
    }

    #[test]
    fn stock_desktop_without_a_place_guild_uses_only_the_exact_channel_in_the_snapshot() {
        let guild = ROOM.guild.unwrap();
        let shown = roster_room(None, Some(ROOM.channel), None, guild).unwrap();
        assert!(shown == ROOM);
        let rows = vec![row(OWNER, ROOM.channel), row(PEER, ROOM.channel)];
        let event = snapshot(guild, false, rows);
        assert!(read_roster(&event, OWNER, shown).is_some());

        let other_channel = roster_room(None, Some(ROOM.channel + 1), None, guild).unwrap();
        assert!(read_roster(&event, OWNER, other_channel).is_none());
        assert!(roster_room(None, Some(ROOM.channel), Some(guild + 1), guild).is_none());
        assert!(roster_room(None, None, None, guild).is_none());
    }

    #[test]
    fn an_active_room_rejects_an_explicit_conflict_or_an_unrelated_snapshot() {
        let guild = ROOM.guild.unwrap();
        assert!(roster_room(Some(ROOM), Some(ROOM.channel), Some(guild + 1), guild).is_none());
        assert!(roster_room(Some(ROOM), Some(ROOM.channel), None, guild + 1).is_none());
        assert!(roster_room(Some(ROOM), Some(ROOM.channel), None, guild) == Some(ROOM));
        assert!(roster_room(Some(ROOM), Some(ROOM.channel + 1), Some(guild + 1), guild) == Some(ROOM));
    }

    #[test]
    fn keeps_only_the_displayed_room_after_confirming_own_presence() {
        let rows = vec![row(OWNER, ROOM.channel), row(PEER, ROOM.channel), row(OUTSIDE, ROOM.channel + 1)];
        let guild = ROOM.guild.unwrap();
        let (own, peers) = read_roster(&snapshot(guild, false, rows.clone()), OWNER, ROOM).unwrap();
        assert_eq!(own.field("user_id").unwrap().id(), Some(OWNER));
        assert_eq!(peers, BTreeSet::from([PEER]));
        assert!(read_roster(&snapshot(guild + 1, false, rows.clone()), OWNER, ROOM).is_none());
        assert!(read_roster(&snapshot(guild, true, rows.clone()), OWNER, ROOM).is_none());
        assert!(read_roster(&snapshot(guild, false, rows), OUTSIDE, ROOM).is_none());
    }

    #[test]
    fn malformed_inconsistent_or_beyond_capacity_rows_cannot_replace_the_roster() {
        let own = row(OWNER, ROOM.channel);
        let excess = std::iter::once(own.clone())
            .chain((0..=MAX_ACTIVE as u64).map(|index| row(PEER + index, ROOM.channel))).collect();
        let guild = ROOM.guild.unwrap();
        for rows in [
            vec![own.clone(), row(OWNER, ROOM.channel + 1)],
            vec![own.clone(), Value::Null],
            vec![own.clone(), Value::Object(vec![("user_id", Value::Id(PEER)), ("channel_id", Value::Id(ROOM.channel)),
                ("guild_id", Value::Id(guild + 1))])],
            vec![own; MAX_GUILD_VOICE_STATES + 1],
            excess,
        ] {
            assert!(read_roster(&snapshot(guild, false, rows), OWNER, ROOM).is_none());
        }
    }
}
