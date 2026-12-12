/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::journal::{Location, Room};
use crate::room_feed::RoomFeed;

const FIRST_TAG: u32 = 9;
const MAX_NODES: usize = 256;
const MAX_DEPTH: u8 = 3;

pub(crate) type VoiceBatchFeed<Lease> = RoomFeed<Lease, FIRST_TAG>;

// Match the existing WIT accessors so synthetic fixtures exercise the same decoder.
pub(crate) trait BatchValue: Sized {
    fn array_items(&self) -> Option<Vec<Self>>;
    fn field(&self, key: &str) -> Option<Self>;
    fn id(&self) -> Option<u64>;
    fn is_null(&self) -> bool;
}

pub(crate) struct Row<T> {
    pub user: u64,
    pub location: Location,
    pub value: T,
}

pub(crate) fn read_batch<T: BatchValue>(value: T, room: Room) -> Option<Vec<Row<T>>> {
    let guild = room.guild.filter(|&guild| guild != 0)?;
    let mut budget = MAX_NODES;
    let mut rows = Vec::new();
    read(value, guild, None, 0, &mut budget, &mut rows)?;
    Some(rows)
}

fn read<T: BatchValue>(
    value: T,
    expected_guild: u64,
    inherited_guild: Option<u64>,
    depth: u8,
    budget: &mut usize,
    rows: &mut Vec<Row<T>>,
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
            read(item, expected_guild, inherited_guild, depth + 1, budget, rows)?;
        }
        return Some(());
    }

    let declared_guild = match value.field("guild_id") {
        Some(guild) => {
            if guild.id() != Some(expected_guild) { return Some(()); }
            Some(expected_guild)
        }
        None => None,
    };
    let guild = declared_guild.or(inherited_guild);
    if let Some(user) = value.field("user_id") {
        if guild != Some(expected_guild) { return Some(()); }
        let Some(user) = user.id() else { return Some(()) };
        let Some(channel) = value.field("channel_id") else { return Some(()) };
        let location = if channel.is_null() {
            Location::Left(guild)
        } else if let Some(channel) = channel.id() {
            Location::Joined(Room { channel, guild })
        } else {
            return Some(());
        };
        rows.push(Row { user, location, value });
    } else if let Some(states) = value.field("voice_states") {
        let guild = match declared_guild {
            Some(guild) => Some(guild),
            None => match value.field("id") {
                Some(id) if id.id() == Some(expected_guild) => Some(expected_guild),
                Some(_) => return Some(()),
                None => guild,
            },
        };
        read(states, expected_guild, guild, depth + 1, budget, rows)?;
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
    }

    fn voice(user: u64, channel: Option<u64>, guild: Option<Value>) -> Value {
        let mut fields = vec![("user_id", Value::Id(user)), ("channel_id", channel.map_or(Value::Null, Value::Id))];
        if let Some(guild) = guild { fields.push(("guild_id", guild)); }
        Value::Object(fields)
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
        let rows = read_batch(raw, ROOM).unwrap();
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
        let rows = read_batch(current, ROOM).unwrap();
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
