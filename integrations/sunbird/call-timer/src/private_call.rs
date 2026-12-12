/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::timer::Location;

const MAX_STATES: usize = 33;

pub(crate) trait CallValue: Sized {
    fn field(&self, key: &str) -> Option<Self>;
    fn id(&self) -> Option<u64>;
    fn states(&self) -> Option<Vec<Self>>;
    fn is_null(&self) -> bool;
}

pub(crate) fn private_channel(value: &impl CallValue) -> Option<u64> {
    if value.field("guild_id").is_some_and(|guild| !guild.is_null()) {
        return None;
    }
    value.field("channel_id")?.id().filter(|&channel| channel != 0)
}

pub(crate) fn own_call_state<T: CallValue>(event: &T, account: u64, selected: Location) -> Option<T> {
    if account == 0 || selected.guild.is_some() || private_channel(event) != Some(selected.channel) {
        return None;
    }
    let rows = event.field("voice_states")?.states()?;
    if rows.len() > MAX_STATES {
        return None;
    }
    let mut own = rows.into_iter().filter(|row| row.field("user_id").and_then(|id| id.id()) == Some(account));
    let state = own.next()?;
    if own.next().is_none() && private_channel(&state) == Some(selected.channel) {
        return Some(state);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone)]
    enum Value {
        Id(u64),
        Null,
        States(Vec<Self>),
        Fields(Vec<(&'static str, Self)>),
    }

    impl CallValue for Value {
        fn field(&self, key: &str) -> Option<Self> {
            let Self::Fields(fields) = self else { return None };
            fields.iter().find(|(name, _)| *name == key).map(|(_, value)| value.clone())
        }
        fn id(&self) -> Option<u64> {
            match self { Self::Id(id) => Some(*id), _ => None }
        }
        fn states(&self) -> Option<Vec<Self>> {
            match self { Self::States(rows) => Some(rows.clone()), _ => None }
        }
        fn is_null(&self) -> bool { matches!(self, Self::Null) }
    }

    const CALL: Location = Location { channel: 10, guild: None };

    fn row(user: u64, channel: u64, guild: Value) -> Value {
        Value::Fields(vec![("user_id", Value::Id(user)), ("channel_id", Value::Id(channel)), ("guild_id", guild)])
    }

    fn event(channel: u64, guild: Value, rows: Vec<Value>) -> Value {
        Value::Fields(vec![("channel_id", Value::Id(channel)), ("guild_id", guild), ("voice_states", Value::States(rows))])
    }

    #[test]
    fn private_snapshot_observes_only_the_unique_local_member_in_the_displayed_call() {
        let own = row(1, CALL.channel, Value::Null);
        let peer = row(2, CALL.channel, Value::Null);
        assert!(own_call_state(&event(10, Value::Null, vec![peer.clone(), own.clone()]), 1, CALL).is_some());
        assert!(own_call_state(&event(11, Value::Null, vec![own.clone()]), 1, CALL).is_none());
        assert!(own_call_state(&event(10, Value::Id(20), vec![own.clone()]), 1, CALL).is_none());
        assert!(own_call_state(&event(10, Value::Null, vec![peer]), 1, CALL).is_none());
        assert!(own_call_state(&event(10, Value::Null, vec![own.clone(), own.clone()]), 1, CALL).is_none());
        assert!(own_call_state(&event(10, Value::Null, vec![own; MAX_STATES + 1]), 1, CALL).is_none());
        assert!(own_call_state(&event(10, Value::Null, vec![row(1, 11, Value::Null)]), 1, CALL).is_none());
        assert!(own_call_state(&event(10, Value::Null, vec![row(1, 10, Value::Id(20))]), 1, CALL).is_none());
    }
}
