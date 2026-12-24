/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet};

const MIN: u64 = 10_000_000_000_000_000;
const MAX_RECENT: usize = 1_024;
const TTL_MS: u64 = 15 * 60_000;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Key {
    pub account: u64,
    pub guild: u64,
    pub channel: u64,
    pub message: u64,
}

// Keep only the ids of confirmed muted messages. A later authorless
// MESSAGE_UPDATE can refer to one of them without storing message content.
#[derive(Default)]
pub struct Recent(BTreeMap<Key, u64>);

impl Recent {
    pub fn applies(&mut self, key: Key, now: u64, confirmed: Option<bool>) -> bool {
        if [key.account, key.guild, key.channel, key.message].into_iter().any(|id| id < MIN) {
            return false;
        }
        match confirmed {
            Some(false) => {
                self.0.remove(&key);
                false
            }
            Some(true) => {
                if self.0.len() >= MAX_RECENT && !self.0.contains_key(&key)
                    && let Some((&oldest, _)) = self.0.iter().min_by_key(|(_, seen)| **seen)
                {
                    self.0.remove(&oldest);
                }
                self.0.insert(key, now);
                true
            }
            None => {
                let Some(&seen) = self.0.get(&key) else { return false };
                if now >= seen && now - seen < TTL_MS { return true; }
                self.0.remove(&key);
                false
            }
        }
    }
}

#[derive(Default)]
pub struct Rules(BTreeSet<u64>);

impl Rules {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let mut ids = BTreeSet::new();
        for part in raw.split(|c: char| c == ',' || c.is_whitespace()).filter(|s| !s.is_empty()) {
            let id = part.parse::<u64>().ok().filter(|n| *n >= MIN && n.to_string() == part)
                .ok_or("Identifiant utilisateur incorrect.")?;
            ids.insert(id);
            if ids.len() > 1024 {
                return Err("Maximum de 1 024 utilisateurs.".into());
            }
        }
        Ok(Self(ids))
    }

    pub fn empty(&self) -> bool { self.0.is_empty() }

    pub fn applies(&self, user: Option<u64>, foreground: Option<u64>, author: Option<u64>, guild: Option<u64>) -> bool {
        matches!((user, author, guild), (Some(me), Some(sender), Some(server))
            if server >= MIN && me >= MIN && Some(me) == foreground && sender != me && self.0.contains(&sender))
    }
}

// Never invent missing fields on a partial MESSAGE_UPDATE.
pub trait Row {
    fn has(&self, key: &str) -> bool;
    fn replace(&self, key: &str, json: &str);
}

pub fn silence(row: &impl Row) {
    for (field, value) in [("mentions", "[]"), ("mention_roles", "[]"), ("mention_everyone", "false")] {
        if row.has(field) {
            row.replace(field, value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::BTreeMap};

    const ME: u64 = MIN + 1;
    const SENDER: u64 = MIN + 2;
    const SERVER: u64 = MIN + 3;
    const KEY: Key = Key { account: ME, guild: SERVER, channel: MIN + 4, message: MIN + 5 };

    #[test]
    fn edits_without_an_author_require_a_recent_matching_muted_message() {
        let mut recent = Recent::default();
        assert!(!recent.applies(KEY, 10, None));
        assert!(recent.applies(KEY, 10, Some(true)));
        assert!(recent.applies(KEY, 11, None));
        for other in [Key { account: SENDER, ..KEY }, Key { guild: ME, ..KEY },
            Key { channel: SERVER, ..KEY }, Key { message: ME, ..KEY }] {
            assert!(!recent.applies(other, 11, None));
        }
        assert!(!recent.applies(KEY, 10 + TTL_MS, None));
        assert!(recent.applies(KEY, 20, Some(true)));
        assert!(!recent.applies(KEY, 19, None));
        assert!(recent.applies(KEY, 20, Some(true)));
        assert!(!recent.applies(KEY, 21, Some(false)));
        assert!(!recent.applies(KEY, 22, None));
    }

    #[test]
    fn cache_drops_the_oldest_record_and_rejects_malformed_keys() {
        let mut recent = Recent::default();
        assert!(!recent.applies(Key { message: 0, ..KEY }, 0, Some(true)));
        for i in 0..=MAX_RECENT as u64 {
            assert!(recent.applies(Key { message: KEY.message + i, ..KEY }, i, Some(true)));
        }
        assert_eq!(recent.0.len(), MAX_RECENT);
        assert!(!recent.applies(KEY, 10_000, None));
        assert!(recent.applies(Key { message: KEY.message + 1, ..KEY }, 10_000, None));
    }

    #[test]
    fn only_muted_guild_authors_on_verified_accounts() {
        let rules = Rules::parse(&format!("{SENDER}, {ME}")).unwrap();
        assert!(rules.applies(Some(ME), Some(ME), Some(SENDER), Some(SERVER)));
        for (author, server) in [(Some(SENDER), None), (Some(ME), Some(SERVER)), (None, Some(SERVER)),
            (Some(SERVER), Some(SERVER)), (Some(SENDER), Some(0))] {
            assert!(!rules.applies(Some(ME), Some(ME), author, server));
        }
        assert!(!rules.applies(Some(ME), Some(SENDER), Some(SENDER), Some(SERVER)));
        assert!(!rules.applies(None, None, Some(SENDER), Some(SERVER)));
    }

    #[test]
    fn list_validation_is_atomic_and_bounded() {
        assert!(Rules::parse("  , ").unwrap().empty());
        assert_eq!(Rules::parse(&format!("{ME}\n{ME}, {SENDER}")).unwrap().0.len(), 2);
        for id in ["0","-1","111","1234567890123456789A","18446744073709551616"] {
            assert!(Rules::parse(&format!("{ME},{id}")).is_err());
        }
        assert!(Rules::parse(&(0..1025).map(|d| (MIN + d).to_string()).collect::<Vec<_>>().join(",")).is_err());
    }

    struct Message(RefCell<BTreeMap<String, String>>);
    impl Row for Message {
        fn has(&self, key: &str) -> bool { self.0.borrow().contains_key(key) }
        fn replace(&self, key: &str, json: &str) { self.0.borrow_mut().insert(key.into(), json.into()); }
    }

    #[test]
    fn keep_text_and_media_and_only_remove_ping_metadata() {
        let row = Message(RefCell::new(BTreeMap::from([
            ("content".into(), "@everyone".into()), ("attachments".into(), "[{}]".into()),
            ("mentions".into(), "[{}]".into()), ("mention_roles".into(), "[22]".into()),
            ("mention_everyone".into(), "true".into())
        ])));
        silence(&row);
        let values = row.0.borrow();
        assert_eq!(values["content"], "@everyone");
        assert_eq!(values["attachments"], "[{}]");
        assert_eq!(values["mentions"], "[]");
        assert_eq!(values["mention_roles"], "[]");
        assert_eq!(values["mention_everyone"], "false");
    }

    #[test]
    fn partial_edit_does_not_invent_new_fields() {
        let row = Message(RefCell::new(BTreeMap::from([("mention_roles".into(), "[22]".into())])));
        silence(&row);
        assert_eq!(row.0.into_inner(), BTreeMap::from([("mention_roles".into(), "[]".into())]));
    }
}
