/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet};

use crate::{journal::Journal, view::page_entries};

#[derive(Default)]
pub(crate) struct AvatarPage {
    pub(crate) users: BTreeSet<u64>,
    pub(crate) urls: BTreeMap<u64, String>,
    pub(crate) pending: Option<u64>,
}

impl AvatarPage {
    pub(crate) fn follow(&mut self, users: BTreeSet<u64>) -> bool {
        if self.users == users {
            return false;
        }
        self.pending = None;
        self.urls.retain(|user, _| users.contains(user));
        self.users = users;
        true
    }

    pub(crate) fn finish(&mut self, ticket: u64, mut urls: BTreeMap<u64, String>) -> bool {
        if self.pending != Some(ticket) {
            return false;
        }
        self.pending = None;
        urls.retain(|user, _| self.users.contains(user));
        self.urls = urls;
        true
    }
}

pub(crate) fn visible_users(journal: &Journal, page: usize) -> BTreeSet<u64> {
    page_entries(journal, page).map(|entry| entry.user).filter(|user| *user != 0).collect()
}

fn valid_hash(hash: &str) -> bool {
    let hex = hash.strip_prefix("a_").unwrap_or(hash);
    hex.len() == 32 && hex.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn url(guild: Option<u64>, user: u64, member_hash: Option<&str>, user_hash: Option<&str>) -> Option<String> {
    if user == 0 { return None; }
    if let Some(guild) = guild.filter(|guild| *guild != 0)
        && let Some(hash) = member_hash.filter(|hash| valid_hash(hash))
    {
        return Some(format!("https://cdn.discordapp.com/guilds/{guild}/users/{user}/avatars/{hash}.png?size=32"));
    }
    let hash = user_hash.filter(|hash| valid_hash(hash))?;
    Some(format!("https://cdn.discordapp.com/avatars/{user}/{hash}.png?size=32"))
}

pub(crate) fn initials(name: Option<&str>) -> String {
    let initials = name.into_iter().flat_map(str::split_whitespace)
        .filter_map(|word| word.chars().find(|character| character.is_alphanumeric()))
        .take(2)
        .flat_map(char::to_uppercase)
        .take(2)
        .collect::<String>();
    if initials.is_empty() { "•".to_owned() } else { initials }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{Filters, Flags, Location, Room};

    #[test]
    fn uses_only_known_discord_avatar_paths_at_a_static_size() {
        let hash = "0123456789abcdef0123456789abcdef";
        let animated = format!("a_{hash}");
        assert_eq!(url(Some(2), 3, Some(&animated), Some(hash)),
            Some(format!("https://cdn.discordapp.com/guilds/2/users/3/avatars/{animated}.png?size=32")));
        assert_eq!(url(None, 3, Some(&animated), Some(hash)),
            Some(format!("https://cdn.discordapp.com/avatars/3/{hash}.png?size=32")));
        assert_eq!(url(Some(2), 3, Some("../other"), Some(hash)), url(None, 3, None, Some(hash)));
        assert_eq!(url(Some(2), 3, Some("https://example.com/image.png"), Some("a_01234")), None);
        assert_eq!(url(Some(2), 3, Some("0123456789ABCDEF0123456789ABCDEF"), None), None);
        assert_eq!(url(Some(2), 0, Some(hash), Some(hash)), None);
    }

    #[test]
    fn replacing_or_clearing_the_visible_users_discards_unrelated_and_stale_results() {
        let mut page = AvatarPage::default();
        assert!(page.follow(BTreeSet::from([1, 2, 3])));
        page.pending = Some(7);
        assert!(!page.follow(BTreeSet::from([3, 1, 2])));
        assert!(page.finish(7, BTreeMap::from([(1, "one".into()), (3, "three".into()), (8, "eight".into())])));
        assert!(page.follow(BTreeSet::from([3, 4])));
        assert_eq!(page.urls, BTreeMap::from([(3, "three".into())]));
        page.pending = Some(8);
        assert!(!page.finish(7, BTreeMap::from([(3, "old".into())])));
        assert!(page.follow(BTreeSet::new()));
        assert!(!page.finish(8, BTreeMap::from([(3, "stale".into())])));
        assert!(page.urls.is_empty());
    }

    #[test]
    fn requests_only_distinct_users_on_the_current_page_after_journal_filtering() {
        let room = Room { channel: 100, guild: Some(200) };
        let filters = Filters { join_leave: true, ..Filters::default() };
        let mut journal = Journal::default();
        journal.set_account(Some(1));
        journal.ready(1, 123);
        journal.own_state(1, 123, Location::Joined(room), 1_000, true);
        for user in [2, 3, 4] {
            journal.observe(user, Location::Joined(room), Flags::default(), None, 1_001, filters);
            journal.observe(user, Location::Left(room.guild), Flags::default(), None, 1_002, filters);
        }
        journal.observe(4, Location::Joined(room), Flags::default(), None, 1_003, filters);

        assert_eq!(visible_users(&journal, 0), BTreeSet::from([3, 4]));
        assert_eq!(visible_users(&journal, 1), BTreeSet::from([1, 2]));
        assert!(visible_users(&journal, 2).is_empty());
        journal.retain_people(|user| user != 4);
        assert_eq!(visible_users(&journal, 0), BTreeSet::from([1, 2, 3]));
    }

    #[test]
    fn uses_a_short_initial_or_a_text_marker_without_a_cached_avatar() {
        assert_eq!(initials(Some("Étoile du nord")), "ÉD");
        assert_eq!(initials(Some(" ⚡GLaDOS")), "G");
        assert_eq!(initials(Some("✨")), "•");
        assert_eq!(initials(None), "•");
    }
}
