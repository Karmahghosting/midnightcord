/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(crate) const MAX_CHANNELS: usize = 32;
const MAX_DOCUMENT_BYTES: usize = 4_096;
const MAX_CALL_BYTES: usize = 65_536;
const MAX_RINGING: usize = 32;

pub(crate) type Channels = BTreeSet<u64>;

pub(crate) fn valid_id(id: u64) -> bool {
    id >= 10_000_000_000_000_000
}

pub(crate) fn snowflake(text: &str) -> Option<u64> {
    if text.starts_with('0') || !(17..=20).contains(&text.len()) || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok().filter(|&id| valid_id(id))
}

pub(crate) fn storage_key(owner: u64) -> String {
    format!("IgnoreCalls:v1:{owner}")
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    owner: String,
    channels: Vec<String>,
}

pub(crate) fn decode(raw: &str, owner: u64) -> Option<Channels> {
    if raw.len() > MAX_DOCUMENT_BYTES {
        return None;
    }
    let saved: Saved = serde_json::from_str(raw).ok()?;
    if snowflake(&saved.owner) != Some(owner) || saved.channels.len() > MAX_CHANNELS {
        return None;
    }
    let mut channels = Channels::new();
    for channel in saved.channels {
        if !channels.insert(snowflake(&channel)?) {
            return None;
        }
    }
    Some(channels)
}

pub(crate) fn encode(owner: u64, channels: &Channels) -> String {
    serde_json::to_string(&Saved {
        owner: owner.to_string(),
        channels: channels.iter().map(u64::to_string).collect(),
    }).expect("validated identifiers serialize as strings")
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Mode {
    Ring,
    Temporary,
    Permanent,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Account {
    pub(crate) owner: u64,
    pub(crate) generation: u64,
}

pub(crate) struct Preferences {
    pub(crate) account: Account,
    pub(crate) revision: u64,
    durable: Option<Channels>,
    temporary: Channels,
    verified: Channels,
    deleted: Channels,
}

impl Preferences {
    pub(crate) fn new(account: Account, durable: Option<Channels>) -> Self {
        Self { account, revision: 0, durable, temporary: Channels::new(), verified: Channels::new(), deleted: Channels::new() }
    }

    pub(crate) fn rules(&self) -> Channels {
        self.temporary.iter().chain(self.durable.iter().flatten()).copied().collect()
    }

    pub(crate) fn mode(&self, channel: u64) -> Mode {
        if self.temporary.contains(&channel) {
            Mode::Temporary
        } else if self.durable.as_ref().is_some_and(|durable| durable.contains(&channel)) {
            Mode::Permanent
        } else {
            Mode::Ring
        }
    }

    pub(crate) fn may_silence(&self, account: Account, channel: u64) -> bool {
        self.account == account && self.verified.contains(&channel) && self.mode(channel) != Mode::Ring
    }

    pub(crate) fn verify(&mut self, account: Account, revision: u64, verified: Channels) {
        if self.account == account && self.revision == revision {
            self.verified = verified.intersection(&self.rules()).filter(|id| !self.deleted.contains(id)).copied().collect();
        }
    }

    pub(crate) fn forget(&mut self, channel: u64) {
        self.verified.remove(&channel);
        self.revision = self.revision.saturating_add(1);
    }

    pub(crate) fn channel_changed(&mut self, channel: u64, deleted: bool) {
        if self.mode(channel) != Mode::Ring && deleted {
            self.deleted.insert(channel);
        } else if !deleted {
            self.deleted.remove(&channel);
        }
        self.forget(channel);
    }

    pub(crate) fn change(
        &mut self,
        channel: u64,
        mode: Mode,
        save: impl FnOnce(&Channels) -> bool,
    ) -> bool {
        let Some(mut durable) = self.durable.clone() else { return false };
        if mode != Mode::Ring && (self.deleted.contains(&channel)
            || self.mode(channel) == Mode::Ring && self.rules().len() >= MAX_CHANNELS) {
            return false;
        }
        let changed = if mode == Mode::Permanent { durable.insert(channel) } else { durable.remove(&channel) };
        if changed && !save(&durable) {
            return false;
        }
        self.durable = Some(durable);
        self.temporary.remove(&channel);
        if mode == Mode::Temporary {
            self.temporary.insert(channel);
        }
        self.forget(channel);
        if mode != Mode::Ring {
            self.verified.insert(channel);
        } else {
            self.deleted.remove(&channel);
        }
        true
    }
}

pub(crate) fn quiet_call(raw: &str, owner: u64, channel: u64) -> Option<String> {
    if !valid_id(owner) || !valid_id(channel) || raw.len() > MAX_CALL_BYTES {
        return None;
    }
    let mut event = serde_json::from_str::<Value>(raw).ok()?;
    let fields = event.as_object_mut()?;
    if fields.get("channel_id")?.as_str().and_then(snowflake) != Some(channel)
        || fields.get("guild_id").is_some_and(|guild| !guild.is_null()) {
        return None;
    }
    let ringing = fields.get_mut("ringing")?.as_array_mut()?;
    if ringing.len() > MAX_RINGING || ringing.iter().any(|id| id.as_str().and_then(snowflake).is_none()) {
        return None;
    }
    let owner = owner.to_string();
    let before = ringing.len();
    ringing.retain(|id| id.as_str() != Some(&owner));
    (ringing.len() != before).then(|| event.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ALICE: u64 = 123456789012345671;
    const BOB: u64 = 123456789012345672;
    const CHARLIE: u64 = 123456789012345673;
    const ROOM: u64 = 133456789012345671;
    const GROUP: u64 = 133456789012345672;

    fn alice(generation: u64) -> Account {
        Account { owner: ALICE, generation }
    }

    #[test]
    fn only_removes_the_verified_recipient_from_both_public_call_shapes() {
        for extra in [json!({"voice_states": [{"user_id": BOB.to_string()}]}), json!({})] {
            let mut raw = json!({
                "channel_id": GROUP.to_string(),
                "ringing": [BOB.to_string(), ALICE.to_string(), CHARLIE.to_string(), ALICE.to_string()],
                "region": "local",
                "flags": 17,
            });
            raw.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            let mut expected = raw.clone();
            expected["ringing"] = json!([BOB.to_string(), CHARLIE.to_string()]);
            let output: Value = serde_json::from_str(&quiet_call(&raw.to_string(), ALICE, GROUP).unwrap()).unwrap();
            assert_eq!(output, expected);
        }
    }

    #[test]
    fn ignores_unsafe_or_irrelevant_call_payloads() {
        let mut raw = json!({"channel_id": ROOM.to_string(), "ringing": [ALICE.to_string(), BOB.to_string()]});
        assert!(quiet_call(&raw.to_string(), CHARLIE, ROOM).is_none());
        assert!(quiet_call(&raw.to_string(), ALICE, GROUP).is_none());
        raw["guild_id"] = json!(CHARLIE.to_string());
        assert!(quiet_call(&raw.to_string(), ALICE, ROOM).is_none());
        raw["guild_id"] = Value::Null;
        raw["ringing"] = json!([ALICE.to_string(), {"id": BOB.to_string()}]);
        assert!(quiet_call(&raw.to_string(), ALICE, ROOM).is_none());
        raw["ringing"] = json!(vec![ALICE.to_string(); MAX_RINGING + 1]);
        assert!(quiet_call(&raw.to_string(), ALICE, ROOM).is_none());
    }

    #[test]
    fn account_and_generation_bind_every_cache_result() {
        let first = alice(1);
        let mut rules = Preferences::new(first, Some(Channels::from([ROOM])));
        assert!(!rules.may_silence(first, ROOM));
        rules.verify(Account { owner: BOB, generation: 1 }, 0, Channels::from([ROOM]));
        assert!(!rules.may_silence(first, ROOM));
        rules.verify(first, 0, Channels::from([ROOM, GROUP]));
        assert!(rules.may_silence(first, ROOM));
        assert!(!rules.may_silence(alice(2), ROOM));
        assert!(!rules.may_silence(first, GROUP));
        rules.forget(ROOM);
        rules.verify(first, 0, Channels::from([ROOM]));
        assert!(!rules.may_silence(first, ROOM));
    }

    #[test]
    fn temporary_rules_disappear_on_restart_and_failed_writes_do_not_change_either_mode() {
        let account = alice(1);
        assert_eq!(storage_key(ALICE), format!("IgnoreCalls:v1:{ALICE}"));
        assert_ne!(storage_key(ALICE), storage_key(BOB));
        let mut rules = Preferences::new(account, Some(Channels::new()));
        assert!(rules.change(ROOM, Mode::Temporary, |_| panic!("no persistent write")));
        assert!(!rules.change(ROOM, Mode::Permanent, |_| false));
        assert_eq!(rules.mode(ROOM), Mode::Temporary);
        assert!(rules.change(GROUP, Mode::Permanent, |ids| {
            assert_eq!(ids, &Channels::from([GROUP]));
            true
        }));
        let stored = encode(ALICE, &Channels::from([GROUP]));
        let later = Preferences::new(alice(2), decode(&stored, ALICE));
        assert_eq!(later.mode(ROOM), Mode::Ring);
        assert_eq!(later.mode(GROUP), Mode::Permanent);
        assert!(decode(&stored, BOB).is_none());
        assert!(!rules.change(GROUP, Mode::Ring, |_| false));
        assert_eq!(rules.mode(GROUP), Mode::Permanent);
        assert!(rules.change(GROUP, Mode::Ring, |ids| ids.is_empty()));
        assert!(!rules.may_silence(account, GROUP));
    }

    #[test]
    fn deletion_blocks_reverification_of_a_stale_cache_row() {
        let account = alice(1);
        let mut rules = Preferences::new(account, Some(Channels::from([GROUP])));
        rules.verify(account, 0, Channels::from([GROUP]));
        assert!(rules.may_silence(account, GROUP));
        rules.channel_changed(GROUP, true);
        rules.verify(account, rules.revision, Channels::from([GROUP]));
        assert!(!rules.may_silence(account, GROUP));
        assert!(!rules.change(GROUP, Mode::Temporary, |_| panic!("a deleted room cannot be muted")));
        rules.channel_changed(GROUP, false);
        rules.verify(account, rules.revision, Channels::from([GROUP]));
        assert!(rules.may_silence(account, GROUP));
    }

    #[test]
    fn invalid_or_duplicate_saved_ids_are_never_replaced() {
        let raw = json!({"owner": ALICE.to_string(), "channels": [ROOM.to_string(), ROOM.to_string()]});
        let mut rules = Preferences::new(alice(1), decode(&raw.to_string(), ALICE));
        assert!(!rules.change(ROOM, Mode::Permanent, |_| panic!("keep the invalid file")));
        assert!(!rules.may_silence(alice(1), ROOM));
        assert!(decode(&" ".repeat(MAX_DOCUMENT_BYTES + 1), ALICE).is_none());
    }
}
