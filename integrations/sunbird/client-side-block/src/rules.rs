/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

// Never detach a thread starter or a forwarded message. A partial reply
// can still have its nested text concealed without changing its type.
pub fn detachable(kind: Option<u64>, target: Option<u64>, reference: Option<u64>) -> bool {
    kind == Some(19) && target.is_some_and(|id| id != 0 && reference == Some(id))
}

pub struct Rules {
    users: BTreeSet<u64>,
    excluded: BTreeSet<u64>,
    included: BTreeSet<u64>,
}

fn ids(value: &str) -> Result<BTreeSet<u64>, &'static str> {
    if value.len() > 8192 {
        return Err("Liste trop longue (8 Kio maximum).");
    }
    value.split([',', '\n']).map(str::trim).filter(|s| !s.is_empty()).map(|id| {
        if id.starts_with('0') || !(17..=20).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Identifiant Discord invalide.");
        }
        id.parse().map_err(|_| "Identifiant Discord hors limites.")
    }).collect()
}

impl Rules {
    pub fn parse(users: &str, included: &str, excluded: &str) -> Result<Option<Self>, &'static str> {
        let users = ids(users)?;
        if users.is_empty() {
            return Ok(None);
        }
        Ok(Some(Self { users, included: ids(included)?, excluded: ids(excluded)? }))
    }

    pub fn enabled_in(&self, guild: Option<u64>) -> bool {
        // A history item can lack a guild even in a server. Never infer one
        // from the visible channel of a different window.
        match guild {
            None => self.included.is_empty() && self.excluded.is_empty(),
            Some(id) => id != 0 && !self.excluded.contains(&id)
                && (self.included.is_empty() || self.included.contains(&id)),
        }
    }

    pub fn hidden(&self, owner: u64, author: Option<u64>) -> bool {
        owner != 0 && author.is_some_and(|id| id != owner && self.users.contains(&id))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: &str = "123456789012345678";
    const SECOND: &str = "223456789012345678";
    const ID: u64 = 123456789012345678;
    const GUILD: u64 = 223456789012345678;

    #[test]
    fn detach_only_verified_reply_previews_and_keep_the_actual_message() {
        assert!(detachable(Some(19), Some(ID), Some(ID)));
        for kind in [None, Some(0), Some(21)] {
            assert!(!detachable(kind, Some(ID), Some(ID)));
        }
        for target in [None, Some(0), Some(ID + 1)] {
            assert!(!detachable(Some(19), target, Some(ID)));
        }
    }

    #[test]
    fn exact_manual_ids_ignore_self_and_unknown_authors() {
        let input = format!(" {FIRST},\n{SECOND}, {FIRST}");
        let filter = Rules::parse(&input, "", "").unwrap().unwrap();
        assert_eq!(filter.users.len(), 2);
        assert!(filter.enabled_in(None));
        assert!(filter.hidden(1, Some(ID)));
        assert!(!filter.hidden(0, Some(ID)));
        assert!(!filter.hidden(ID, Some(ID)));
        assert!(!filter.hidden(1, Some(ID + 1)));
        assert!(!filter.hidden(1, None));
    }

    #[test]
    fn exclusions_win_and_unknown_guilds_never_match_a_scoped_rule() {
        let both = format!("{FIRST}, {SECOND}");
        let scoped = Rules::parse(FIRST, &both, FIRST).unwrap().unwrap();
        assert!(!scoped.enabled_in(None));
        assert!(!scoped.enabled_in(Some(ID)));
        assert!(!scoped.enabled_in(Some(ID + 1)));
        assert!(scoped.enabled_in(Some(GUILD)));
        let except = Rules::parse(FIRST, "", SECOND).unwrap().unwrap();
        assert!(!except.enabled_in(None));
        assert!(!except.enabled_in(Some(GUILD)));
        assert!(except.enabled_in(Some(ID)));
    }

    #[test]
    fn an_invalid_exception_never_silently_broadens_the_filter() {
        assert!(Rules::parse("  \n,", "", "").unwrap().is_none());
        for malformed in ["0", "012345678901234567", "18446744073709551616", "2e17", "someone"] {
            assert!(Rules::parse(FIRST, malformed, "").is_err());
            assert!(Rules::parse(FIRST, "", malformed).is_err());
            assert!(Rules::parse(malformed, "", "").is_err());
        }
    }
}
