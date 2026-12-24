/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet};

use super::message_menu_scope::Selection;

const MIN: u64 = 10_000_000_000_000_000;
pub const LIMIT: usize = 1024;
const MAX_PEERS: usize = 64;

pub fn account(current: Option<u64>, foreground: Option<u64>) -> Option<u64> {
    current.filter(|&id| id >= MIN && foreground == Some(id))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Target {
    pub scope: Selection,
    pub author: u64,
}

impl Target {
    pub fn new(scope: Selection, author: Option<u64>) -> Option<Self> {
        let author = author?;
        if [scope.account, scope.channel, scope.message, author].iter().any(|&id| id < MIN)
            || scope.guild.is_some_and(|id| id < MIN) || author == scope.account
        {
            return None;
        }
        Some(Self { scope, author })
    }
}

#[derive(Default)]
pub struct Session {
    owner: Option<u64>,
    entries: BTreeMap<(u64, u64), Target>,
    offered: Option<(Target, bool)>,
    peers: BTreeSet<(u64, u64)>,
    offered_peer: Option<(Target, bool, u64)>,
    serial: u64,
}

impl Session {
    pub fn observe(&mut self, owner: Option<u64>) {
        if self.owner != owner {
            self.clear();
            self.owner = owner;
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.offered = None;
        self.peers.clear();
        self.offered_peer = None;
    }

    pub fn contains(&self, target: Target) -> bool {
        self.owner == Some(target.scope.account)
            && (self.hidden_peer(target) || self.entries.get(&(target.scope.channel, target.scope.message)) == Some(&target))
    }

    fn hidden_peer(&self, target: Target) -> bool {
        target.scope.guild.is_none() && self.peers.contains(&(target.scope.channel, target.author))
    }

    pub fn offer_peer(&mut self, target: Target, hide: bool) -> bool {
        if self.owner != Some(target.scope.account) || target.scope.guild.is_some() || self.hidden_peer(target) == hide {
            return false;
        }
        let Some(next) = self.serial.checked_add(1) else { return false };
        self.serial = next;
        self.offered_peer = Some((target, hide, next));
        true
    }

    pub fn peer_ticket(&self, target: Target, hide: bool) -> Option<u64> {
        let (offered, action, serial) = self.offered_peer?;
        (target == offered && hide == action && self.owner == Some(target.scope.account)).then_some(serial)
    }

    pub fn confirm_peer(&mut self, target: Target, hide: bool, serial: u64, verified: bool) -> Result<bool, ()> {
        if self.peer_ticket(target, hide) != Some(serial) { return Ok(false); }
        self.offered_peer = None;
        if !verified { return Ok(false); }
        self.offered = None;
        let key = (target.scope.channel, target.author);
        if hide {
            if self.peers.len() >= MAX_PEERS { return Err(()); }
            Ok(self.peers.insert(key))
        } else {
            Ok(self.peers.remove(&key))
        }
    }

    pub fn active_in(&self, owner: u64, channel: u64) -> bool {
        self.owner == Some(owner) && (self.entries.range((channel, 0)..=(channel, u64::MAX)).next().is_some()
            || self.peers.range((channel, 0)..=(channel, u64::MAX)).next().is_some())
    }

    pub fn offer(&mut self, target: Target, hide: bool) -> bool {
        if self.owner != Some(target.scope.account) || self.hidden_peer(target) || self.contains(target) == hide {
            return false;
        }
        self.offered = Some((target, hide));
        true
    }

    pub fn confirm(&mut self, target: Target, hide: bool) -> Result<bool, ()> {
        if self.offered.take() != Some((target, hide)) || self.owner != Some(target.scope.account) {
            return Ok(false);
        }
        let key = (target.scope.channel, target.scope.message);
        if hide {
            if self.entries.len() >= LIMIT { return Err(()); }
            self.entries.insert(key, target);
        } else {
            self.entries.remove(&key);
        }
        Ok(true)
    }
}

// Both the WASM adapter and tests use the same local-only transformation.
// Keep the row, its author, timestamp and pagination anchors.
pub trait Row {
    fn set_json(&mut self, key: &str, value: &str) -> bool;
    fn remove_field(&mut self, key: &str);
}

pub fn conceal(row: &mut impl Row) {
    if !row.set_json("content", r#""[Message masqué pour cette session]""#) { return; }
    row.set_json("type", "0");
    row.set_json("mention_everyone", "false");
    for key in ["attachments", "embeds", "components", "sticker_items", "stickers", "message_snapshots",
        "reactions", "mentions", "mention_roles", "mention_channels"]
    {
        row.set_json(key, "[]");
    }
    for key in ["referenced_message", "message_reference", "poll", "thread", "resolved",
        "interaction", "interaction_metadata", "activity", "application"]
    {
        row.remove_field(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    impl Row for Value {
        fn set_json(&mut self, key: &str, value: &str) -> bool {
            self[key] = serde_json::from_str(value).unwrap();
            true
        }

        fn remove_field(&mut self, key: &str) {
            self.as_object_mut().unwrap().remove(key);
        }
    }

    const OWNER: u64 = MIN + 1;
    const CHANNEL: u64 = MIN + 2;
    const AUTHOR: u64 = MIN + 3;
    const MESSAGE: u64 = MIN + 4;

    fn target(id: u64) -> Target {
        let scope = Selection::new(Some(OWNER), Some(CHANNEL), None, Some(CHANNEL), None, Some(id)).unwrap();
        Target::new(scope, Some(AUTHOR)).unwrap()
    }

    fn session() -> Session {
        let mut state = Session::default();
        state.observe(Some(OWNER));
        state
    }

    fn hide(state: &mut Session, item: Target) {
        assert!(state.offer(item, true));
        assert_eq!(state.confirm(item, true), Ok(true));
    }

    #[test]
    fn private_masks_cover_only_the_selected_peer_and_keep_individual_selections() {
        let mut state = session();
        let item = target(MESSAGE);
        hide(&mut state, item);
        assert!(state.offer_peer(item, true));
        let ticket = state.peer_ticket(item, true).unwrap();
        assert_eq!(state.confirm_peer(item, true, ticket, true), Ok(true));
        let later = target(MESSAGE + 1);
        assert!(state.contains(later));
        assert!(state.active_in(OWNER, CHANNEL));
        assert!(!state.offer(later, false));
        assert!(!state.contains(Target { author: AUTHOR + 1, ..later }));
        let other_channel = Selection { channel: CHANNEL + 1, ..later.scope };
        assert!(!state.contains(Target { scope: other_channel, ..later }));
        let server = Target { scope: Selection { guild: Some(MIN + 8), ..later.scope }, ..later };
        assert!(!state.contains(server));
        assert!(!state.offer_peer(server, true));
        assert!(state.offer_peer(later, false));
        let show = state.peer_ticket(later, false).unwrap();
        assert_eq!(state.confirm_peer(later, false, show, true), Ok(true));
        assert!(state.contains(item));
        assert!(!state.contains(later));
    }

    #[test]
    fn private_masks_require_positive_cache_verification_and_reject_stale_tickets() {
        let mut state = session();
        let item = target(MESSAGE);
        assert!(state.offer_peer(item, true));
        let first = state.peer_ticket(item, true).unwrap();
        assert_eq!(state.confirm_peer(item, true, first, false), Ok(false));
        assert_eq!(state.confirm_peer(item, true, first, true), Ok(false));
        assert!(state.offer_peer(item, true));
        let second = state.peer_ticket(item, true).unwrap();
        state.observe(None);
        state.observe(Some(OWNER));
        assert!(state.offer_peer(item, true));
        assert_eq!(state.confirm_peer(item, true, second, true), Ok(false));
        assert!(!state.contains(item));
        assert!(!state.active_in(OWNER, CHANNEL));
    }

    #[test]
    fn conceal_and_reveal_keep_ids_and_use_the_next_incoming_version() {
        let item = target(MESSAGE);
        let mut state = session();
        let mut original = json!({
            "id": MESSAGE, "channel_id":CHANNEL, "timestamp":"utc", "author":{"id":AUTHOR},
            "content":"avant", "type":19, "attachments":[{}], "embeds":[{}], "sticker_items":[{}],
            "mentions":[{}], "message_snapshots":[{}], "components":[{}], "reactions":[{}],
            "poll":{"question":"question"}, "referenced_message":{"content":"citation"}
        });
        let display = |state: &Session, original: &Value| {
            let mut shown = original.clone();
            if state.contains(item) { conceal(&mut shown); }
            shown
        };
        hide(&mut state, item);
        let shown = display(&state, &original);
        assert_eq!(shown["content"], "[Message masqué pour cette session]");
        for key in ["id", "channel_id", "timestamp", "author"] { assert_eq!(shown[key], original[key]); }
        for key in ["attachments", "embeds", "sticker_items", "mentions", "message_snapshots", "components", "reactions"] {
            assert_eq!(shown[key], json!([]));
        }
        assert!(shown.get("poll").is_none() && shown.get("referenced_message").is_none());
        assert!(state.offer(item, false));
        assert_eq!(state.confirm(item, false), Ok(true));
        original["content"] = json!("après");
        assert_eq!(display(&state, &original), original);
    }

    #[test]
    fn no_self_no_guessing_and_only_the_selected_message() {
        let item = target(MESSAGE);
        for author in [Some(OWNER), Some(0), None] { assert!(Target::new(item.scope, author).is_none()); }
        assert_eq!(account(Some(OWNER), Some(OWNER)), Some(OWNER));
        for other in [Some(0), Some(AUTHOR), None] { assert_eq!(account(Some(OWNER), other), None); }
        let mut state = session();
        hide(&mut state, item);
        assert!(state.active_in(OWNER, CHANNEL));
        assert!(!state.active_in(OWNER, CHANNEL + 1));
        assert!(!state.contains(target(MESSAGE + 1)));
        assert!(!state.contains(Target::new(item.scope, Some(AUTHOR + 1)).unwrap()));
        assert!(Selection::new(Some(OWNER), Some(CHANNEL), None, Some(CHANNEL + 1), None, Some(MESSAGE)).is_none());
    }

    #[test]
    fn stale_menu_or_switching_away_and_back_never_reuses_selection() {
        let item = target(MESSAGE);
        let mut state = session();
        assert!(state.offer(item, true));
        assert_eq!(state.confirm(target(MESSAGE + 1), true), Ok(false));
        assert_eq!(state.confirm(item, true), Ok(false));
        hide(&mut state, item);
        assert!(state.offer(item, false));
        state.observe(Some(OWNER + 9));
        state.observe(Some(OWNER));
        assert!(!state.contains(item));
        assert_eq!(state.confirm(item, false), Ok(false));
        hide(&mut state, item);
        state.observe(None);
        assert!(!state.contains(item));
    }

    #[test]
    fn bounded_without_evicting_another_selection_and_reset_is_local() {
        let mut state = session();
        for n in 0..LIMIT { hide(&mut state, target(MESSAGE + n as u64)); }
        let extra = target(MESSAGE + LIMIT as u64);
        assert!(state.offer(extra, true));
        assert_eq!(state.confirm(extra, true), Err(()));
        assert!(state.contains(target(MESSAGE)));
        state.clear();
        assert!(!state.active_in(OWNER, CHANNEL));
        hide(&mut state, extra);
    }
}
