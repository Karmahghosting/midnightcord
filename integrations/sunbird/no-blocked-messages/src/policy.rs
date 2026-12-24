/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet};

pub const BLOCKED: u8 = 1;
pub const IGNORED: u8 = 2;
pub type Relationships = BTreeMap<u64, u8>;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Decision { Show, Quiet, Hide }

pub fn snowflake(text: &str) -> Option<u64> {
    if !(17..=20).contains(&text.len()) || text.starts_with('0') || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

pub fn account(current: Option<u64>, foreground: Option<u64>) -> Option<u64> {
    current.filter(|&id| Some(id) == foreground && id >= 10_000_000_000_000_000)
}

// The owner row is mandatory even when no relationship qualifies. Reject an
// incomplete or ambiguous result instead of merging it with a previous account.
pub fn snapshot<'a>(
    owner: u64,
    mut rows: impl Iterator<Item = Option<(&'a str, i64)>>,
) -> Option<Relationships> {
    let (id, flags) = rows.next()??;
    if snowflake(id)? != owner || flags != 0 {
        return None;
    }
    let mut ids = Relationships::new();
    for row in rows {
        let (id, flags) = row?;
        let id = snowflake(id)?;
        if id == owner || !(1..=3).contains(&flags) || ids.len() >= 4096
            || ids.insert(id, flags as u8).is_some()
        {
            return None;
        }
    }
    Some(ids)
}

#[derive(Clone, Copy)]
pub struct Ticket {
    pub owner: u64,
    pub revision: u64,
}

#[derive(Default)]
pub struct State {
    owner: Option<u64>,
    revision: u64,
    ids: Relationships,
    // Restrict previously verified entries until a burst of changes settles.
    // These are never consulted for filtering or populated from new IDs.
    suspended: Relationships,
}

impl State {
    pub fn owner(&self) -> Option<u64> {
        self.owner
    }

    pub fn invalidate(&mut self, owner: u64, subject: u64, allowed: u8) -> Ticket {
        if self.owner != Some(owner) {
            self.ids.clear();
            self.suspended.clear();
            self.owner = Some(owner);
        }
        if self.ids.remove(&subject).is_some() || self.suspended.contains_key(&subject) {
            self.suspended.insert(subject, allowed);
        }
        self.revision = self.revision.wrapping_add(1);
        Ticket { owner, revision: self.revision }
    }

    // Drop the previous view before any asynchronous read. A new gateway
    // event invalidates an older query even if the account has not changed.
    pub fn reset(&mut self, owner: Option<u64>) -> Option<Ticket> {
        self.ids.clear();
        self.suspended.clear();
        self.owner = owner;
        self.revision = self.revision.wrapping_add(1);
        Some(Ticket { owner: owner?, revision: self.revision })
    }

    pub fn current(&self, ticket: Ticket, selected: Option<u64>) -> bool {
        selected == Some(ticket.owner) && self.owner == selected && self.revision == ticket.revision
    }

    pub fn complete(&mut self, ticket: Ticket, selected: Option<u64>, mut ids: Relationships) {
        if self.current(ticket, selected) {
            for (id, allowed) in std::mem::take(&mut self.suspended) {
                restrict(&mut ids, id, allowed);
            }
            self.ids = ids;
        }
    }

    pub fn active(&self, owner: u64) -> bool {
        self.owner == Some(owner) && !self.ids.is_empty()
    }

    pub fn decision(&self, owner: u64, rules: &Rules, message: Message) -> Decision {
        if !self.active(owner) || message.author == owner || message.author == 0
            || (message.kind == 24 && rules.allow_automod)
        {
            return Decision::Show;
        }
        let classify = |id: u64| {
            let Some(flags) = self.ids.get(&id) else { return Decision::Show };
            let suppressed = flags & BLOCKED != 0 || (rules.ignored && flags & IGNORED != 0);
            if !suppressed { Decision::Show }
            else if rules.hide_by_default != rules.exceptions.contains(&id) { Decision::Hide }
            else if rules.disable_notifications { Decision::Quiet }
            else { Decision::Show }
        };
        // A thread starter (type 21) is attributed to the creator of the
        // thread even when the opening message was written by someone else.
        if message.kind == 21 && let Some(original) = message.reply_to {
            return classify(original);
        }
        let reply = message.reply_to.filter(|_| rules.replies || message.bot);
        [Some(message.author), message.interaction, reply].into_iter().flatten()
            .map(classify).max().unwrap_or(Decision::Show)
    }

    #[cfg(test)]
    fn hide(&self, owner: u64, rules: &Rules, message: Message) -> bool {
        self.decision(owner, rules, message) == Decision::Hide
    }
}

pub fn restrict(ids: &mut Relationships, id: u64, allowed: u8) {
    if let Some(flags) = ids.get_mut(&id) {
        *flags &= allowed;
        if *flags == 0 {
            ids.remove(&id);
        }
    }
}

pub struct Rules {
    pub ignored: bool,
    pub disable_notifications: bool,
    pub allow_automod: bool,
    pub replies: bool,
    pub hide_by_default: bool,
    pub exceptions: BTreeSet<u64>,
}

pub fn exceptions(text: &str) -> Option<BTreeSet<u64>> {
    if text.len() > 8192 {
        return None;
    }
    text.split(',').map(str::trim).filter(|s| !s.is_empty()).map(snowflake).collect()
}

#[derive(Clone, Copy, Default)]
pub struct Message {
    pub author: u64,
    pub kind: u64,
    pub bot: bool,
    pub interaction: Option<u64>,
    pub reply_to: Option<u64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: u64 = 10_000_000_000_000_001;
    const OTHER: u64 = OWNER + 1;
    const BLOCK: u64 = OWNER + 2;
    const IGNORE: u64 = OWNER + 3;

    fn setup() -> (State, Rules, Message) {
        let mut state = State::default();
        let ticket = state.reset(Some(OWNER)).unwrap();
        state.complete(ticket, Some(OWNER), Relationships::from([(BLOCK, BLOCKED), (IGNORE, IGNORED)]));
        let rules = Rules {
            ignored: true, disable_notifications: false, allow_automod: true, replies: false, hide_by_default: true,
            exceptions: BTreeSet::new(),
        };
        (state, rules, Message { author: BLOCK, ..Message::default() })
    }

    #[test]
    fn notifications_can_be_silenced_for_visible_exceptions_and_never_unhide_other_matches() {
        let (state, mut rules, message) = setup();
        rules.exceptions.insert(BLOCK);
        assert_eq!(state.decision(OWNER, &rules, message), Decision::Show);
        rules.disable_notifications = true;
        assert_eq!(state.decision(OWNER, &rules, message), Decision::Quiet);
        assert_eq!(state.decision(OTHER, &rules, message), Decision::Show);
        assert_eq!(state.decision(OWNER, &rules, Message { author: OTHER, ..message }), Decision::Show);
        let mixed = Message { interaction: Some(IGNORE), ..message };
        assert_eq!(state.decision(OWNER, &rules, mixed), Decision::Hide);
        rules.ignored = false;
        assert_eq!(state.decision(OWNER, &rules, mixed), Decision::Quiet);
        rules.hide_by_default = false;
        assert_eq!(state.decision(OWNER, &rules, mixed), Decision::Hide);
    }

    #[test]
    fn thread_starters_follow_the_original_post_when_verified() {
        let (state, rules, message) = setup();
        let starter = Message { kind: 21, reply_to: Some(OTHER), ..message };
        assert!(!state.hide(OWNER, &rules, starter));
        assert!(state.hide(OWNER, &rules, Message { author: OTHER, reply_to: Some(BLOCK), ..starter }));
        assert!(state.hide(OWNER, &rules, Message { reply_to: None, ..starter }));
        assert!(!state.hide(OWNER, &rules, Message { author: OWNER, reply_to: Some(BLOCK), ..starter }));
    }

    #[test]
    fn identity_must_match_and_result_must_be_unambiguous() {
        assert_eq!(account(Some(OWNER), Some(OWNER)), Some(OWNER));
        for (a, b) in [(None, None), (Some(0), Some(0)), (Some(OWNER), None), (Some(OWNER), Some(OTHER))] {
            assert_eq!(account(a, b), None);
        }
        let me = Some(("10000000000000001", 0));
        let blocked = Some(("10000000000000003", 1));
        assert_eq!(snapshot(OWNER, [me, blocked].into_iter()), Some(Relationships::from([(BLOCK, BLOCKED)])));
        for rows in [
            vec![blocked], vec![me, None], vec![me, blocked, blocked], vec![me, me],
            vec![me, Some(("10000000000000003", 0))], vec![me, Some(("10000000000000001", 2))],
            vec![me, Some(("18446744073709551616", 1))],
        ] {
            assert!(snapshot(OWNER, rows.into_iter()).is_none());
        }
        assert!(snapshot(OTHER, [me, blocked].into_iter()).is_none());
    }

    #[test]
    fn invalidation_releases_only_the_changed_user_and_cancels_pending_reads() {
        let (mut state, rules, message) = setup();
        let first = state.invalidate(OWNER, BLOCK, 0);
        assert!(!state.hide(OWNER, &rules, message));
        assert!(state.hide(OWNER, &rules, Message { author: IGNORE, ..message }));
        let next = state.invalidate(OWNER, IGNORE, IGNORED);
        assert_eq!(state.owner(), Some(OWNER));
        assert!(!state.current(first, Some(OWNER)));
        assert!(state.current(next, Some(OWNER)));
        assert!(!state.active(OWNER));
        state.complete(next, Some(OWNER), Relationships::from([(BLOCK, BLOCKED), (IGNORE, IGNORED)]));
        assert!(!state.hide(OWNER, &rules, message));
        assert!(state.hide(OWNER, &rules, Message { author: IGNORE, ..message }));
        assert!(state.suspended.is_empty());
    }

    #[test]
    fn relationships_and_account_switches_cancel_older_reads_including_aba() {
        let (mut state, rules, message) = setup();
        let old = state.reset(Some(OWNER)).unwrap();
        let fresh = state.reset(Some(OWNER)).unwrap();
        state.complete(fresh, Some(OWNER), Relationships::new());
        state.complete(old, Some(OWNER), Relationships::from([(BLOCK, BLOCKED)]));
        assert!(!state.hide(OWNER, &rules, message));
        state.reset(Some(OTHER));
        state.reset(Some(OWNER));
        state.complete(fresh, Some(OWNER), Relationships::from([(BLOCK, BLOCKED)]));
        assert!(!state.active(OWNER));
        let ticket = state.reset(Some(OWNER)).unwrap();
        state.complete(ticket, Some(OTHER), Relationships::from([(BLOCK, BLOCKED)]));
        assert!(!state.active(OWNER));
    }

    #[test]
    fn exceptions_invert_only_verified_relationships() {
        let (state, mut rules, message) = setup();
        assert!(state.hide(OWNER, &rules, message));
        assert!(!state.hide(OTHER, &rules, message));
        rules.exceptions = exceptions("10000000000000003, 10000000000000002, ").unwrap();
        assert!(exceptions("10000000000000003, +7").is_none());
        assert!(!state.hide(OWNER, &rules, message));
        rules.hide_by_default = false;
        assert!(state.hide(OWNER, &rules, message));
        assert!(!state.hide(OWNER, &rules, Message { author: OTHER, ..message }));
        assert!(!state.hide(OWNER, &rules, Message { author: IGNORE, ..message }));
    }

    #[test]
    fn ignored_automod_and_self_are_distinct() {
        let (state, mut rules, mut message) = setup();
        message.author = IGNORE;
        assert!(state.hide(OWNER, &rules, message));
        rules.ignored = false;
        assert!(!state.hide(OWNER, &rules, message));
        message.author = BLOCK;
        message.kind = 24;
        assert!(!state.hide(OWNER, &rules, message));
        rules.allow_automod = false;
        assert!(state.hide(OWNER, &rules, message));
        message.author = OWNER;
        message.interaction = Some(BLOCK);
        assert!(!state.hide(OWNER, &rules, message));
    }

    #[test]
    fn explicit_reply_author_and_bot_interactions_are_supported() {
        let (state, mut rules, mut message) = setup();
        message.author = OTHER;
        message.reply_to = Some(BLOCK);
        assert!(!state.hide(OWNER, &rules, message));
        rules.replies = true;
        assert!(state.hide(OWNER, &rules, message));
        rules.replies = false;
        message.bot = true;
        assert!(state.hide(OWNER, &rules, message));
        message.reply_to = None;
        message.interaction = Some(IGNORE);
        assert!(state.hide(OWNER, &rules, message));
    }
}
