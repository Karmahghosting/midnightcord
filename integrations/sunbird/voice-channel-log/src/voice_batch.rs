/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use crate::journal::{Location, Room};
use crate::room_feed::RoomFeed;

const FIRST_TAG: u32 = 9;
const MAX_NODES: usize = 256;
const MAX_DEPTH: u8 = 3;
const MAX_GUILD_ROSTER: usize = 512;

pub(crate) type VoiceBatchFeed<Lease> = RoomFeed<Lease, FIRST_TAG>;

// Match the existing WIT accessors so synthetic fixtures exercise the same decoder.
pub(crate) trait BatchValue: Sized {
    fn array_items(&self) -> Option<Vec<Self>>;
    fn field(&self, key: &str) -> Option<Self>;
    fn id(&self) -> Option<u64>;
    fn is_null(&self) -> bool;
    fn is_false(&self) -> bool;
}

pub(crate) struct Row<T> {
    pub user: u64,
    pub location: Location,
    pub value: T,
}

pub(crate) struct Batch<T> {
    pub(crate) rows: Vec<Row<T>>,
    pub(crate) proven: bool,
}

pub(crate) enum GuildRoster<T> {
    Outside,
    Uncertain,
    Complete { own: T, peers: Vec<(u64, T)> },
}

pub(crate) fn read_guild_roster<T: BatchValue>(value: T, room: Room, account: u64) -> GuildRoster<T> {
    let Some(guild) = room.guild else { return GuildRoster::Outside };
    if value.field("id").and_then(|id| id.id()) != Some(guild) {
        return GuildRoster::Outside;
    }

    fn decode<T: BatchValue>(value: T, room: Room, guild: u64, account: u64) -> Option<(T, Vec<(u64, T)>)> {
        if value.field("unavailable").is_some_and(|flag| !flag.is_null() && !flag.is_false()) {
            return None;
        }
        let rows = value.field("voice_states")?.array_items()?;
        if rows.len() > MAX_GUILD_ROSTER { return None; }
        let mut own = None;
        let mut peers = Vec::new();
        let mut seen = BTreeSet::new();
        for row in rows {
            let user = row.field("user_id")?.id()?;
            let channel = row.field("channel_id")?.id()?;
            if !seen.insert(user)
                || row.field("guild_id").is_some_and(|id| !id.is_null() && id.id() != Some(guild))
            {
                return None;
            }
            if channel == room.channel {
                if user == account {
                    own = Some(row);
                } else {
                    peers.push((user, row));
                }
            }
        }
        Some((own?, peers))
    }

    match decode(value, room, guild, account) {
        Some((own, peers)) => GuildRoster::Complete { own, peers },
        None => GuildRoster::Uncertain,
    }
}

pub(crate) fn read_batch<T: BatchValue>(value: T, room: Room) -> Option<Batch<T>> {
    let guild = room.guild.filter(|&guild| guild != 0)?;
    let mut budget = MAX_NODES;
    let mut batch = Batch { rows: Vec::new(), proven: true };
    read(value, guild, None, 0, &mut budget, &mut batch)?;
    Some(batch)
}

fn read<T: BatchValue>(
    value: T,
    expected_guild: u64,
    inherited_guild: Option<u64>,
    depth: u8,
    budget: &mut usize,
    batch: &mut Batch<T>,
) -> Option<()> {
    if depth > MAX_DEPTH || *budget == 0 {
        return None;
    }
    *budget -= 1;

    if let Some(items) = value.array_items() {
        if items.len() > *budget {
            return None;
        }
        for item in items {
            read(item, expected_guild, inherited_guild, depth + 1, budget, batch)?;
        }
        return Some(());
    }

    let declared_guild = match value.field("guild_id") {
        Some(guild) => {
            let Some(guild) = guild.id() else {
                batch.proven = false;
                return Some(());
            };
            if guild != expected_guild { return Some(()); }
            Some(expected_guild)
        }
        None => None,
    };
    let guild = declared_guild.or(inherited_guild);
    if let Some(user) = value.field("user_id") {
        let (Some(user), Some(channel)) = (user.id(), value.field("channel_id")) else {
            batch.proven = false;
            return Some(());
        };
        if guild != Some(expected_guild) {
            batch.proven = false;
            return Some(());
        }
        let location = if channel.is_null() {
            Location::Left(guild)
        } else if let Some(channel) = channel.id() {
            Location::Joined(Room { channel, guild })
        } else {
            batch.proven = false;
            return Some(());
        };
        batch.rows.push(Row { user, location, value });
    } else if let Some(states) = value.field("voice_states") {
        let reported_id = value.field("id");
        if declared_guild.is_some() && reported_id.as_ref().is_some_and(|id| id.id() != declared_guild) {
            batch.proven = false;
        }
        let guild = match declared_guild {
            Some(guild) => Some(guild),
            None => match reported_id {
                Some(id) if id.id() == Some(expected_guild) => Some(expected_guild),
                Some(id) => {
                    if id.id().is_none() {
                        batch.proven = false;
                    }
                    return Some(());
                }
                None => guild,
            },
        };
        read(states, expected_guild, guild, depth + 1, budget, batch)?;
    } else {
        batch.proven = false;
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOM: Room = Room { channel: 100, guild: Some(11) };
    const OTHER: Room = Room { channel: 200, ..ROOM };

    #[derive(Clone)]
    enum Value {
        Null,
        Id(u64),
        Flag(bool),
        Array(Vec<Self>),
        Object(Vec<(&'static str, Self)>),
    }

    impl BatchValue for Value {
        fn array_items(&self) -> Option<Vec<Self>> {
            match self { Self::Array(items) => Some(items.clone()), _ => None }
        }
        fn field(&self, key: &str) -> Option<Self> {
            match self {
                Self::Object(fields) => fields.iter().find(|(name, _)| *name == key).map(|(_, value)| value.clone()),
                _ => None,
            }
        }
        fn id(&self) -> Option<u64> {
            match self { Self::Id(id) if *id != 0 => Some(*id), _ => None }
        }
        fn is_null(&self) -> bool { matches!(self, Self::Null) }
        fn is_false(&self) -> bool { matches!(self, Self::Flag(false)) }
    }

    fn voice(user: u64, channel: Option<u64>, guild: Option<Value>) -> Value {
        let mut fields = vec![("user_id", Value::Id(user)), ("channel_id", channel.map_or(Value::Null, Value::Id))];
        if let Some(guild) = guild { fields.push(("guild_id", guild)); }
        Value::Object(fields)
    }

    fn guild_snapshot(id: u64, unavailable: bool, rows: Vec<Value>) -> Value {
        Value::Object(vec![("id", Value::Id(id)), ("unavailable", Value::Flag(unavailable)), ("voice_states", Value::Array(rows))])
    }

    #[test]
    fn a_private_snapshot_needs_unique_members_of_the_exact_conversation() {
        use crate::{blocked_users::Scope, private_call::roster};
        let room = Room { channel: ROOM.channel, guild: None };
        let scope = Scope { account: 1, room };
        let envelope = |rows| Value::Object(vec![("channel_id", Value::Id(room.channel)), ("voice_states", Value::Array(rows))]);
        let own = voice(1, Some(room.channel), None);
        let peer = voice(2, Some(room.channel), Some(Value::Null));
        let event = envelope(vec![own.clone(), peer.clone()]);
        let baseline = roster(&event, scope).unwrap();
        assert_eq!(baseline.own.field("user_id").unwrap().id(), Some(1));
        assert_eq!(baseline.peers[0].0, 2);
        assert!(roster(&event, Scope { room: OTHER, ..scope }).is_none());
        assert!(roster(&envelope(vec![peer.clone()]), scope).is_none());
        assert!(roster(&envelope(vec![own.clone(), peer.clone(), peer]), scope).is_none());
        assert!(roster(&envelope(vec![own.clone(), voice(2, Some(OTHER.channel), None)]), scope).is_none());
        assert!(roster(&envelope(vec![own, voice(2, Some(room.channel), ROOM.guild.map(Value::Id))]), scope).is_none());
    }

    #[test]
    fn guild_roster_contains_only_the_exact_confirmed_room() {
        let rows = vec![
            voice(1, Some(ROOM.channel), None),
            voice(2, Some(ROOM.channel), ROOM.guild.map(Value::Id)),
            voice(3, Some(OTHER.channel), None),
        ];
        let GuildRoster::Complete { own, peers } = read_guild_roster(guild_snapshot(11, false, rows.clone()), ROOM, 1)
            else { panic!("expected an exact room roster") };
        assert_eq!(own.field("user_id").and_then(|id| id.id()), Some(1));
        assert_eq!(peers.iter().map(|(id, _)| *id).collect::<Vec<_>>(), [2]);
        assert!(matches!(read_guild_roster(guild_snapshot(22, false, rows.clone()), ROOM, 1), GuildRoster::Outside));
        assert!(matches!(read_guild_roster(guild_snapshot(11, true, rows), ROOM, 1), GuildRoster::Uncertain));
    }

    #[test]
    fn guild_roster_rejects_missing_own_row_duplicates_and_malformed_occupants() {
        let own = voice(1, Some(ROOM.channel), None);
        for rows in [
            vec![voice(1, Some(OTHER.channel), None)],
            vec![own.clone(), voice(1, Some(OTHER.channel), None)],
            vec![own.clone(), voice(2, None, None)],
            vec![own.clone(), voice(2, Some(ROOM.channel), Some(Value::Id(34)))],
            vec![own; MAX_GUILD_ROSTER + 1],
        ] {
            assert!(matches!(read_guild_roster(guild_snapshot(11, false, rows), ROOM, 1), GuildRoster::Uncertain));
        }
    }

    #[test]
    fn reads_native_shapes_and_requires_exact_guild_proof_on_each_row() {
        let raw = Value::Array(vec![
            voice(1, Some(ROOM.channel), ROOM.guild.map(Value::Id)),
            voice(2, Some(ROOM.channel), Some(Value::Id(900))),
            voice(3, None, None),
            Value::Object(vec![
                ("id", Value::Id(11)),
                ("voice_states", Value::Array(vec![
                    voice(4, None, None),
                    voice(5, Some(ROOM.channel), Some(Value::Null)),
                    voice(6, Some(OTHER.channel), None),
                    voice(7, Some(ROOM.channel), Some(Value::Id(900))),
                    voice(0, Some(ROOM.channel), None),
                ])),
            ]),
            Value::Object(vec![
                ("guild_id", Value::Id(900)),
                ("voice_states", Value::Array(vec![voice(8, Some(ROOM.channel), ROOM.guild.map(Value::Id))])),
            ]),
        ]);
        let Batch { rows, proven } = read_batch(raw, ROOM).unwrap();
        assert!(!proven);
        assert_eq!(rows.iter().map(|row| row.user).collect::<Vec<_>>(), [1, 4, 6]);
        assert!(matches!(rows[0].location, Location::Joined(room) if room == ROOM));
        assert!(matches!(rows[1].location, Location::Left(guild) if guild == ROOM.guild));
        assert!(matches!(rows[2].location, Location::Joined(room) if room == OTHER));
        assert!(rows[0].value.field("user_id").is_some());
    }

    #[test]
    fn drops_overflow_or_excess_nesting_as_a_unit() {
        assert!(read_batch(Value::Array(vec![Value::Null; MAX_NODES]), ROOM).is_none());
        let nested = (0..=MAX_DEPTH).fold(Value::Null, |value, _| Value::Array(vec![value]));
        let earlier = voice(1, Some(ROOM.channel), ROOM.guild.map(Value::Id));
        assert!(read_batch(Value::Array(vec![earlier, nested]), ROOM).is_none());
        assert!(read_batch(Value::Array(Vec::new()), Room { guild: None, ..ROOM }).is_none());
    }

    #[test]
    fn a_nested_wrapper_with_a_different_guild_cannot_inherit_the_active_one() {
        let nested = Value::Object(vec![
            ("id", Value::Id(900)),
            ("voice_states", Value::Array(vec![voice(1, Some(ROOM.channel), None)])),
        ]);
        let current = Value::Object(vec![
            ("guild_id", Value::Id(11)),
            ("voice_states", Value::Array(vec![nested, voice(2, Some(ROOM.channel), None)])),
        ]);
        let Batch { rows, proven } = read_batch(current, ROOM).unwrap();
        assert!(proven);
        assert_eq!(rows.iter().map(|row| row.user).collect::<Vec<_>>(), [2]);
    }

    #[test]
    fn scopes_batch_tags_by_account_and_room_without_colliding_with_soundboard() {
        let mut batch = VoiceBatchFeed::<()>::default();
        let mut soundboard = crate::soundboard::SoundboardFeed::<()>::default();
        for room in [ROOM, OTHER] {
            soundboard.update(Some((1, room)), true, |tag, _| {
                assert_eq!(tag % 2, 0);
                Some(())
            });
            batch.update(Some((1, room)), true, |tag, _| {
                assert_eq!(tag % 2, 1);
                Some(())
            });
        }
        assert!(!batch.owns(FIRST_TAG, 1, ROOM));
        assert!(!batch.owns(FIRST_TAG + 2, 2, OTHER));
        assert!(batch.owns(FIRST_TAG + 2, 1, OTHER));
        batch.update(None, true, |_, _| unreachable!());
        assert!(!batch.owns(FIRST_TAG + 2, 1, OTHER));
    }
}
