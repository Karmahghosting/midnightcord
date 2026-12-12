/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use crate::journal::Room;

const MAX_BLOCKED: usize = 1_024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Scope {
    pub(crate) account: u64,
    pub(crate) room: Room,
}

#[derive(Default)]
pub(crate) struct BlockedUsers {
    scope: Option<Scope>,
    next_ticket: u64,
    pending: Option<u64>,
    reload: bool,
    blocked: Option<BTreeSet<u64>>,
    // The relationship event has no receiving account. Suppress a possible new block in
    // this call even if the foreground cache still shows the previous state.
    withheld: BTreeSet<u64>,
    uncertain_changes: bool,
}

impl BlockedUsers {
    pub(crate) fn set_scope(&mut self, scope: Option<Scope>) -> Option<u64> {
        if self.scope == scope {
            return None;
        }
        let next_ticket = self.next_ticket;
        *self = Self { scope, next_ticket, ..Self::default() };
        self.schedule()
    }

    fn schedule(&mut self) -> Option<u64> {
        self.scope?;
        if self.pending.is_some() {
            self.reload = true;
            return None;
        }
        let ticket = self.next_ticket.checked_add(1)?;
        self.next_ticket = ticket;
        self.pending = Some(ticket);
        Some(ticket)
    }

    pub(crate) fn changed(&mut self, possible_block: bool, user: Option<u64>) -> Option<u64> {
        let affected = user.filter(|_| possible_block);
        if possible_block && affected.is_none() {
            self.uncertain_changes = true;
        }
        if let Some(user) = affected {
            if self.withheld.len() < MAX_BLOCKED {
                self.withheld.insert(user);
            } else if !self.withheld.contains(&user) {
                self.uncertain_changes = true;
            }
        }
        self.schedule()
    }

    pub(crate) fn request(&self, ticket: u64) -> Option<Scope> {
        self.scope.filter(|_| self.pending == Some(ticket))
    }

    pub(crate) fn complete(
        &mut self,
        scope: Scope,
        ticket: u64,
        blocked: Option<BTreeSet<u64>>,
    ) -> Option<u64> {
        if self.request(ticket) != Some(scope) {
            return None;
        }
        self.pending = None;
        if std::mem::take(&mut self.reload) {
            return self.schedule();
        }
        self.blocked = blocked;
        None
    }

    pub(crate) fn allows(&self, scope: Scope, user: u64) -> bool {
        user == scope.account || (self.scope == Some(scope) && !self.uncertain_changes
            && !self.withheld.contains(&user)
            && self.blocked.as_ref().is_some_and(|blocked| !blocked.contains(&user)))
    }

    pub(crate) fn available(&self) -> bool {
        !self.uncertain_changes && self.blocked.is_some()
    }
}

pub(crate) fn decode_rows<'a>(
    account: u64,
    rows: impl IntoIterator<Item = Option<(&'a str, &'a str)>>,
) -> Option<BTreeSet<u64>> {
    let mut verified = false;
    let mut blocked = BTreeSet::new();
    for row in rows {
        let (kind, id) = row?;
        if id.starts_with('0') || id.len() > 20 || !id.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let id = id.parse::<u64>().ok()?;
        match kind {
            "owner" if id == account && !verified && id != 0 => verified = true,
            "blocked" if id != account && id != 0 && blocked.len() < MAX_BLOCKED => {
                if !blocked.insert(id) {
                    return None;
                }
            }
            _ => return None,
        }
    }
    verified.then_some(blocked)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CALL: Scope = Scope { account: 1, room: Room { channel: 100, guild: Some(11) } };
    const OTHER_ROOM: Scope = Scope { room: Room { channel: 101, ..CALL.room }, ..CALL };
    const OTHER_ACCOUNT: Scope = Scope { account: 2, ..CALL };

    #[test]
    fn exact_owner_is_required_even_for_an_empty_block_list() {
        assert_eq!(decode_rows(1, [Some(("owner", "1"))]), Some(BTreeSet::new()));
        assert_eq!(decode_rows(1, [Some(("blocked", "2")), Some(("owner", "1"))]), Some([2].into()));
        for invalid in [
            vec![Some(("blocked", "2"))],
            vec![Some(("owner", "2"))],
            vec![Some(("owner", "1")), Some(("owner", "1"))],
            vec![Some(("owner", "1")), Some(("blocked", "01"))],
            vec![Some(("owner", "1")), Some(("blocked", "18446744073709551616"))],
            vec![Some(("owner", "1")), Some(("blocked", "2")), Some(("blocked", "2"))],
            vec![Some(("owner", "1")), None],
        ] {
            assert!(decode_rows(1, invalid).is_none());
        }
    }

    #[test]
    fn returns_no_peer_authority_until_loading_and_checks_scope_before_using_it() {
        let mut filter = BlockedUsers::default();
        let ticket = filter.set_scope(Some(CALL)).unwrap();
        assert_eq!(filter.request(ticket), Some(CALL));
        assert!(!filter.available());
        assert!(!filter.allows(CALL, 2));
        assert!(filter.allows(CALL, CALL.account));
        assert_eq!(filter.complete(CALL, ticket, Some([2].into())), None);
        assert!(filter.available());
        assert!(!filter.allows(CALL, 2));
        assert!(filter.allows(CALL, 3));
        assert!(!filter.allows(OTHER_ROOM, 3));
        assert!(!filter.allows(OTHER_ACCOUNT, 3));
        let next = filter.set_scope(Some(OTHER_ROOM)).unwrap();
        assert!(filter.complete(CALL, ticket, Some(BTreeSet::new())).is_none());
        assert!(!filter.allows(OTHER_ROOM, 3));
        assert!(filter.complete(OTHER_ROOM, next, None).is_none());
        assert!(!filter.available());
        assert!(!filter.allows(OTHER_ROOM, 3));
    }

    #[test]
    fn a_possible_block_cannot_be_reopened_by_stale_cache_or_inflight_result() {
        let mut filter = BlockedUsers::default();
        let first = filter.set_scope(Some(CALL)).unwrap();
        assert_eq!(filter.changed(true, Some(2)), None);
        let second = filter.complete(CALL, first, Some(BTreeSet::new())).unwrap();
        assert_eq!(filter.changed(true, Some(3)), None);
        let third = filter.complete(CALL, second, Some(BTreeSet::new())).unwrap();
        assert_eq!(filter.complete(CALL, third, Some(BTreeSet::new())), None);
        assert!(filter.available());
        assert!(!filter.allows(CALL, 2));
        assert!(!filter.allows(CALL, 3));
        assert!(filter.allows(CALL, 4));
        let unreadable = filter.changed(true, None).unwrap();
        assert_eq!(filter.complete(CALL, unreadable, Some(BTreeSet::new())), None);
        assert!(filter.allows(CALL, 1));
        assert!(!filter.allows(CALL, 4));
        filter.set_scope(None);
        assert!(!filter.allows(CALL, 4));
    }
}
