/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use crate::activity::Scope;

const MAX_BLOCKED: usize = 1_024;
const MIN_READ_INTERVAL_MS: u64 = 5_000;
const RETRY_AFTER_ERROR_MS: u64 = 15_000;
const SNAPSHOT_MS: u64 = 30_000;
const REFRESH_EARLY_MS: u64 = 2_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Read {
    pub scope: Scope,
    ticket: u64,
    revision: u64,
}

struct Snapshot {
    users: BTreeSet<u64>,
    since: u64,
    until: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Withheld {
    None,
    User(u64),
    Everyone,
}

#[derive(Default)]
pub(crate) struct Blocked {
    account: Option<u64>,
    scope: Option<Scope>,
    ticket: u64,
    revision: u64,
    pending: Option<Read>,
    next_read: u64,
    dirty: bool,
    snapshot: Option<Snapshot>,
    // Gateway relationship events do not prove their receiving account. Their only immediate
    // effect can be to withhold activity until the exact account's cache confirms a block.
    withheld: BTreeSet<u64>,
    uncertain: bool,
}

impl Blocked {
    pub fn set_scope(&mut self, account: Option<u64>, scope: Option<Scope>) -> bool {
        let scope = scope.filter(|scope| Some(scope.account) == account);
        if self.scope == scope && self.account == account {
            return false;
        }
        // Blocks are account-wide. Moving between guilds or through a DM must not forget a
        // possible block that has arrived but is still missing from the account's cache.
        let same_account = account.is_some() && self.account == account;
        let withheld = if same_account { std::mem::take(&mut self.withheld) } else { BTreeSet::new() };
        *self = Self {
            account, scope, ticket: self.ticket, withheld, uncertain: same_account && self.uncertain,
            next_read: if same_account { self.next_read } else { 0 }, ..Self::default()
        };
        true
    }

    pub fn changed(&mut self, possible_block: bool, user: Option<u64>) -> Withheld {
        if self.account.is_none() {
            return Withheld::None;
        }
        self.dirty = true;
        self.revision = self.revision.wrapping_add(1);
        if !possible_block || self.uncertain {
            return Withheld::None;
        }
        if let Some(user) = user {
            if self.withheld.contains(&user) {
                return Withheld::None;
            }
            if self.withheld.len() < MAX_BLOCKED {
                self.withheld.insert(user);
                return Withheld::User(user);
            }
        }
        self.uncertain = true;
        self.snapshot = None;
        self.withheld.clear();
        Withheld::Everyone
    }

    pub fn schedule(&mut self, now: u64) -> Option<u64> {
        let scope = self.scope?;
        if self.uncertain || self.pending.is_some() || now < self.next_read {
            return None;
        }
        if !self.dirty && self.snapshot.as_ref().is_some_and(|snapshot| now.saturating_add(REFRESH_EARLY_MS) < snapshot.until) {
            return None;
        }
        let ticket = self.ticket.checked_add(1)?;
        self.ticket = ticket;
        self.next_read = now.saturating_add(MIN_READ_INTERVAL_MS);
        self.pending = Some(Read { scope, ticket, revision: self.revision });
        Some(ticket)
    }

    pub fn request(&self, ticket: u64) -> Option<Read> {
        self.pending.filter(|read| read.ticket == ticket)
    }

    pub fn complete(&mut self, read: Read, users: Option<BTreeSet<u64>>, now: u64) -> bool {
        if self.request(read.ticket) != Some(read) || self.scope != Some(read.scope) {
            return false;
        }
        self.pending = None;
        if self.uncertain || read.revision != self.revision {
            return false;
        }
        self.dirty = false;
        let Some(users) = users else {
            self.next_read = now.saturating_add(RETRY_AFTER_ERROR_MS);
            return self.snapshot.take().is_some();
        };
        let changed = self.snapshot.as_ref().is_none_or(|snapshot| snapshot.users != users || snapshot.until <= now);
        self.withheld.retain(|id| !users.contains(id));
        self.snapshot = Some(Snapshot { users, since: now, until: now.saturating_add(SNAPSHOT_MS) });
        changed
    }

    pub fn expire(&mut self, now: u64) -> bool {
        if self.snapshot.as_ref().is_some_and(|snapshot| now < snapshot.since || snapshot.until <= now) {
            self.snapshot = None;
            return true;
        }
        false
    }

    pub fn allows(&self, scope: Scope, user: u64, now: u64) -> bool {
        self.scope == Some(scope) && !self.uncertain && !self.withheld.contains(&user)
            && self.snapshot.as_ref().is_some_and(|snapshot| snapshot.since <= now && now < snapshot.until && !snapshot.users.contains(&user))
    }
}

pub(crate) fn decode_rows<'a>(
    account: u64, rows: impl IntoIterator<Item = Option<(&'a str, &'a str)>>,
) -> Option<BTreeSet<u64>> {
    let mut verified = false;
    let mut blocked = BTreeSet::new();
    for row in rows {
        let (kind, id) = row?;
        let id = canonical_id(id)?;
        match kind {
            "owner" if id == account && !verified => verified = true,
            "blocked" if id != account && blocked.len() < MAX_BLOCKED => {
                if !blocked.insert(id) {
                    return None;
                }
            }
            _ => return None,
        }
    }
    verified.then_some(blocked)
}

pub(crate) fn canonical_id(id: &str) -> Option<u64> {
    if id.starts_with('0') || id.len() > 20 || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    id.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCOPE: Scope = Scope { account: 1, guild: 10 };

    #[test]
    fn a_snapshot_proves_the_exact_owner_and_is_bounded_even_when_incomplete() {
        assert_eq!(decode_rows(1, [Some(("owner", "1"))]), Some(BTreeSet::new()));
        assert_eq!(decode_rows(1, [Some(("owner", "1")), Some(("blocked", "2"))]), Some([2].into()));
        for rows in [
            vec![Some(("blocked", "2"))], vec![Some(("owner", "2"))], vec![Some(("owner", "1")), None],
            vec![Some(("owner", "1")), Some(("blocked", "02"))],
            vec![Some(("owner", "1")), Some(("blocked", "2")), Some(("blocked", "2"))],
        ] {
            assert!(decode_rows(1, rows).is_none());
        }
        let ids = (2..2 + MAX_BLOCKED + 1).map(|id| id.to_string()).collect::<Vec<_>>();
        let rows = std::iter::once(Some(("owner", "1"))).chain(ids.iter().map(|id| Some(("blocked", id.as_str()))));
        assert!(decode_rows(1, rows).is_none());
    }

    #[test]
    fn only_a_fresh_snapshot_of_the_exact_scope_allows_peers() {
        let mut filter = Blocked::default();
        assert!(filter.set_scope(Some(SCOPE.account), Some(SCOPE)));
        let ticket = filter.schedule(0).unwrap();
        let first = filter.request(ticket).unwrap();
        assert!(!filter.allows(SCOPE, 3, 0));
        assert!(filter.complete(first, Some([2].into()), 1));
        assert!(filter.allows(SCOPE, 3, 1));
        assert!(!filter.allows(SCOPE, 2, 1));
        assert!(!filter.allows(Scope { account: 4, ..SCOPE }, 3, 1));
        assert!(!filter.allows(Scope { guild: 12, ..SCOPE }, 3, 1));
        for second in 1..28 {
            assert!(filter.schedule(second * 1_000).is_none());
        }
        assert!(!filter.allows(SCOPE, 3, SNAPSHOT_MS + 1));
        assert!(filter.expire(SNAPSHOT_MS + 1));
        assert!(filter.schedule(SNAPSHOT_MS + 1).is_some());
        assert!(filter.set_scope(None, None));
        assert!(filter.set_scope(Some(SCOPE.account), Some(SCOPE)));
        assert!(!filter.complete(first, Some(BTreeSet::new()), SNAPSHOT_MS + 2));
        assert!(!filter.allows(SCOPE, 3, SNAPSHOT_MS + 2));
    }

    #[test]
    fn relationship_updates_are_coalesced_and_never_let_an_inflight_cache_reveal_a_possible_block() {
        let mut filter = Blocked::default();
        filter.set_scope(Some(SCOPE.account), Some(SCOPE));
        let first = filter.schedule(0).unwrap();
        let first = filter.request(first).unwrap();
        assert_eq!(filter.changed(true, Some(2)), Withheld::User(2));
        assert_eq!(filter.changed(true, Some(2)), Withheld::None);
        assert!(!filter.complete(first, Some(BTreeSet::new()), 1));
        assert!(!filter.allows(SCOPE, 2, 1));
        assert!(filter.schedule(1_000).is_none());
        let refresh = filter.schedule(MIN_READ_INTERVAL_MS).unwrap();
        let refresh = filter.request(refresh).unwrap();
        assert!(filter.complete(refresh, Some(BTreeSet::new()), MIN_READ_INTERVAL_MS + 1));
        assert!(!filter.allows(SCOPE, 2, MIN_READ_INTERVAL_MS + 1));
        assert!(filter.allows(SCOPE, 3, MIN_READ_INTERVAL_MS + 1));
        assert_eq!(filter.changed(true, None), Withheld::Everyone);
        assert!(!filter.allows(SCOPE, 3, MIN_READ_INTERVAL_MS + 1));
        assert!(filter.schedule(SNAPSHOT_MS).is_none());
    }

    #[test]
    fn account_wide_negative_evidence_survives_moving_between_guilds_and_dms() {
        let mut filter = Blocked::default();
        let other = Scope { guild: 11, ..SCOPE };
        assert!(filter.set_scope(Some(SCOPE.account), Some(SCOPE)));
        let old = filter.schedule(0).unwrap();
        let old = filter.request(old).unwrap();
        assert!(filter.set_scope(Some(SCOPE.account), None));
        assert_eq!(filter.changed(true, Some(2)), Withheld::User(2));
        assert!(filter.set_scope(Some(SCOPE.account), Some(other)));
        assert!(!filter.complete(old, Some(BTreeSet::new()), 1));
        assert!(filter.schedule(MIN_READ_INTERVAL_MS - 1).is_none());
        let current = filter.schedule(MIN_READ_INTERVAL_MS).unwrap();
        let current = filter.request(current).unwrap();
        assert!(filter.complete(current, Some(BTreeSet::new()), MIN_READ_INTERVAL_MS + 1));
        assert!(!filter.allows(other, 2, MIN_READ_INTERVAL_MS + 1));
        assert!(filter.allows(other, 3, MIN_READ_INTERVAL_MS + 1));
    }
}
