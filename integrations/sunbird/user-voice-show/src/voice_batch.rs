/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::roster::{Badge, Room, VoiceState};

const FIRST_BATCH_TAG: u32 = 3;
const MAX_NODES: usize = 256;
const MAX_DEPTH: u8 = 3;

pub(crate) struct BatchSubscription<Lease> {
    scope: Option<(u64, Room)>,
    active: Option<(u32, Lease)>,
    next_tag: Option<u32>,
}

impl<Lease> Default for BatchSubscription<Lease> {
    fn default() -> Self {
        Self { scope: None, active: None, next_tag: Some(FIRST_BATCH_TAG) }
    }
}

impl<Lease> BatchSubscription<Lease> {
    pub(crate) fn update(
        &mut self,
        scope: Option<(u64, Room)>,
        subscribe: impl FnOnce(u32) -> Option<Lease>,
    ) {
        // The batch format used here carries a guild on the rows or their envelope.
        let scope = scope.filter(|(_, room)| room.guild.is_some());
        if self.scope == scope {
            return;
        }
        self.active = None;
        self.scope = scope;
        if scope.is_some() && let Some(tag) = self.next_tag {
            self.next_tag = tag.checked_add(1);
            self.active = subscribe(tag).map(|lease| (tag, lease));
        }
    }

    pub(crate) fn owns(&self, tag: u32, scope: (u64, Room)) -> bool {
        self.scope == Some(scope) && self.active.as_ref().is_some_and(|(active, _)| tag == *active)
    }
}

// Keep the narrow WIT JSON surface available to host-independent tests.
pub(crate) trait VoiceValue: Sized {
    fn field(&self, key: &str) -> Option<Self>;
    fn array_items(&self) -> Option<Vec<Self>>;
    fn id(&self) -> Option<u64>;
    fn is_null(&self) -> bool;
    fn is_true(&self) -> bool;
}

pub(crate) fn read_voice_state<T: VoiceValue>(value: &T) -> Option<(u64, VoiceState)> {
    let guild = match value.field("guild_id") {
        Some(guild) if !guild.is_null() => Some(guild.id()?),
        _ => None,
    };
    read_voice_row(value, guild)
}

fn read_voice_row<T: VoiceValue>(value: &T, guild: Option<u64>) -> Option<(u64, VoiceState)> {
    let user = value.field("user_id")?.id()?;
    let channel = value.field("channel_id")?;
    if channel.is_null() {
        return Some((user, VoiceState::Left(guild)));
    }
    let room = Room { guild, channel: channel.id()? };
    let flag = |name| value.field(name).is_some_and(|value| value.is_true());
    let badge = if flag("deaf") || flag("self_deaf") {
        Badge::Deafened
    } else if flag("mute") || flag("self_mute") {
        Badge::Muted
    } else {
        Badge::Connected
    };
    Some((user, VoiceState::Joined(room, badge)))
}

pub(crate) fn read_batch<T: VoiceValue>(value: T, room: Room) -> Option<Vec<(u64, VoiceState)>> {
    let guild = room.guild?;
    let mut budget = MAX_NODES;
    let mut rows = Vec::new();
    read_batch_node(value, guild, None, 0, &mut budget, &mut rows)?;
    Some(rows)
}

fn read_batch_node<T: VoiceValue>(
    node: T,
    guild: u64,
    parent_guild: Option<u64>,
    depth: u8,
    budget: &mut usize,
    rows: &mut Vec<(u64, VoiceState)>,
) -> Option<()> {
    if depth > MAX_DEPTH || *budget == 0 {
        return None;
    }
    *budget -= 1;
    if let Some(items) = node.array_items() {
        if items.len() > *budget {
            return None;
        }
        for item in items {
            read_batch_node(item, guild, parent_guild, depth + 1, budget, rows)?;
        }
        return Some(());
    }

    let mut scope = parent_guild;
    if let Some(declared) = node.field("guild_id") {
        if declared.id() != Some(guild) {
            return Some(());
        }
        scope = Some(guild);
    }

    if let Some(states) = node.field("voice_states") {
        if let Some(declared) = node.field("id") {
            if declared.id() != Some(guild) {
                return Some(());
            }
            scope = Some(guild);
        }
        return read_batch_node(states, guild, scope, depth + 1, budget, rows);
    }

    if scope == Some(guild) {
        rows.extend(read_voice_row(&node, scope));
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::roster::{Change, Roster};

    const ROOM: Room = Room { channel: 100, guild: Some(20) };
    const OTHER_ROOM: Room = Room { channel: 101, ..ROOM };
    const ME: u64 = 10;

    #[derive(Clone)]
    enum Value {
        Id(u64),
        Bool(bool),
        Null,
        Array(Vec<Self>),
        Object(Vec<(&'static str, Self)>),
    }

    impl VoiceValue for Value {
        fn field(&self, key: &str) -> Option<Self> {
            let Self::Object(fields) = self else { return None };
            fields.iter().find(|(name, _)| *name == key).map(|(_, value)| value.clone())
        }

        fn array_items(&self) -> Option<Vec<Self>> {
            let Self::Array(items) = self else { return None };
            Some(items.clone())
        }

        fn id(&self) -> Option<u64> {
            match self { Self::Id(id) if *id != 0 => Some(*id), _ => None }
        }

        fn is_null(&self) -> bool { matches!(self, Self::Null) }

        fn is_true(&self) -> bool { matches!(self, Self::Bool(true)) }
    }

    fn voice(user: u64, channel: Option<u64>, guild: Option<Value>, flags: &[&'static str]) -> Value {
        let mut fields = vec![
            ("user_id", Value::Id(user)),
            ("channel_id", channel.map_or(Value::Null, Value::Id)),
        ];
        if let Some(guild) = guild {
            fields.push(("guild_id", guild));
        }
        fields.extend(flags.iter().map(|&name| (name, Value::Bool(true))));
        Value::Object(fields)
    }

    #[test]
    fn batches_fill_only_the_verified_account_room_and_track_the_same_badges() {
        let batch = Value::Array(vec![
            voice(11, Some(ROOM.channel), ROOM.guild.map(Value::Id), &["self_mute"]),
            voice(12, Some(ROOM.channel), Some(Value::Id(900)), &[]),
            voice(13, Some(ROOM.channel), None, &[]),
            Value::Object(vec![
                ("id", Value::Id(ROOM.guild.unwrap())),
                ("voice_states", Value::Array(vec![
                    voice(14, Some(ROOM.channel), None, &["mute", "self_deaf"]),
                    voice(15, Some(OTHER_ROOM.channel), None, &[]),
                    voice(16, Some(ROOM.channel), Some(Value::Null), &[]),
                    voice(17, None, None, &[]),
                ])),
            ]),
        ]);
        let mut roster = Roster::default();
        roster.set_account(Some(ME));
        let rows = read_batch(batch, ROOM).unwrap();
        assert_eq!(roster.observe_peers((ME, ROOM), &rows), Change::None);
        let own = voice(ME, Some(ROOM.channel), ROOM.guild.map(Value::Id), &[]);
        let (user, state) = read_voice_state(&own).unwrap();
        roster.observe(user, state);
        roster.observe(17, VoiceState::Joined(ROOM, Badge::Connected));
        assert_eq!(roster.observe_peers((ME, ROOM), &rows), Change::All);
        assert_eq!(roster.badge(Some(ME), 11), Some(Badge::Muted));
        assert_eq!(roster.badge(Some(ME), 14), Some(Badge::Deafened));
        for id in [12, 13, 15, 16, 17] {
            assert_eq!(roster.badge(Some(ME), id), None);
        }
        assert_eq!(roster.observe_peers((ME, ROOM), &rows), Change::None);
    }

    #[test]
    fn contradictory_local_row_drops_peer_changes_without_moving_the_account() {
        let mut roster = Roster::default();
        roster.set_account(Some(ME));
        roster.observe(ME, VoiceState::Joined(ROOM, Badge::Connected));
        let rows = [
            (11, VoiceState::Joined(ROOM, Badge::Muted)),
            (ME, VoiceState::Joined(OTHER_ROOM, Badge::Deafened)),
        ];
        assert_eq!(roster.observe_peers((ME, ROOM), &rows), Change::None);
        assert_eq!(roster.scope(), Some((ME, ROOM)));
        assert_eq!(roster.badge(Some(ME), 11), None);
        assert_eq!(roster.badge(Some(ME), ME), Some(Badge::Connected));
        roster.observe(ME, VoiceState::Joined(OTHER_ROOM, Badge::Connected));
        assert_eq!(roster.observe_peers((ME, ROOM), &rows), Change::None);
    }

    #[test]
    fn overflow_and_conflicting_nested_envelopes_fail_closed() {
        assert!(read_batch(Value::Array(vec![Value::Null; MAX_NODES]), ROOM).is_none());
        let nested = (0..=MAX_DEPTH).fold(Value::Null, |value, _| Value::Array(vec![value]));
        assert!(read_batch(nested, ROOM).is_none());
        let nested = Value::Object(vec![
            ("id", Value::Id(900)),
            ("voice_states", Value::Array(vec![voice(11, Some(ROOM.channel), None, &[])])),
        ]);
        let batch = Value::Object(vec![
            ("guild_id", Value::Id(ROOM.guild.unwrap())),
            ("voice_states", Value::Array(vec![nested])),
        ]);
        assert!(read_batch(batch, ROOM).unwrap().is_empty());
    }

    #[test]
    fn batch_lease_is_bound_to_the_room_and_retired_even_when_rejoining() {
        let mut subscription = BatchSubscription::default();
        subscription.update(Some((ME, ROOM)), |_| Some(()));
        let tag = FIRST_BATCH_TAG;
        assert!(subscription.owns(tag, (ME, ROOM)));
        assert!(!subscription.owns(tag, (99, ROOM)));
        assert!(!subscription.owns(tag, (ME, OTHER_ROOM)));
        subscription.update(Some((ME, ROOM)), |_| unreachable!());
        subscription.update(None, |_| unreachable!());
        assert!(!subscription.owns(tag, (ME, ROOM)));
        subscription.update(Some((ME, ROOM)), |_| Some(()));
        assert!(!subscription.owns(tag, (ME, ROOM)));
        assert!(subscription.owns(tag + 1, (ME, ROOM)));
        subscription.update(Some((ME, OTHER_ROOM)), |_| None);
        assert!(!subscription.owns(tag + 1, (ME, ROOM)));
        assert!(!subscription.owns(tag + 2, (ME, OTHER_ROOM)));
    }
}
