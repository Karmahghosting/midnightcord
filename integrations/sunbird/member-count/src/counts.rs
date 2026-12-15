/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::VecDeque;

const MAX_REPLY_BYTES: usize = 1 << 20;
const MAX_EXACT_NUMBER: u64 = 9_007_199_254_740_991;
const CAPACITY: usize = 128;
const VALID_FOR: u64 = 5 * 60_000;
const ABSENT_FOR: u64 = 60_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Counts {
    members: u64,
    online: Option<u64>,
}

impl Counts {
    pub(crate) fn read(body: &str, expected_guild: u64) -> Option<Self> {
        if body.len() > MAX_REPLY_BYTES { return None; }
        let value: serde_json::Value = serde_json::from_str(body).ok()?;
        if value.get("id")?.as_str()? != expected_guild.to_string() { return None; }
        let members = value.get("approximate_member_count")?.as_u64().filter(|&count| count <= MAX_EXACT_NUMBER)?;
        let online = value.get("approximate_presence_count")
            .and_then(serde_json::Value::as_u64)
            .filter(|&count| count <= members);
        Some(Self { members, online })
    }

    pub(crate) fn title(self) -> String {
        let mut label = format!(
            "≈ {} {}",
            group(self.members),
            if self.members == 1 { "membre" } else { "membres" },
        );
        if let Some(online) = self.online {
            label.push_str(&format!(" · ≈ {} en ligne", group(online)));
        }
        label
    }
}

fn group(value: u64) -> String {
    let digits = value.to_string();
    let mut grouped = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index != 0 && (digits.len() - index).is_multiple_of(3) { grouped.push('\u{202f}'); }
        grouped.push(digit);
    }
    grouped
}

struct Entry {
    guild: u64,
    stored_at: u64,
    counts: Option<Counts>,
}

#[derive(Default)]
pub(crate) struct Cache {
    entries: VecDeque<Entry>,
}

impl Cache {
    // A cached refusal is distinct from a new server and gets a shorter cooldown.
    pub(crate) fn get(&self, guild: u64, now: u64) -> Option<Option<Counts>> {
        let entry = self.entries.iter().find(|entry| entry.guild == guild)?;
        let age = now.checked_sub(entry.stored_at)?;
        let lifetime = if entry.counts.is_some() { VALID_FOR } else { ABSENT_FOR };
        (age < lifetime).then_some(entry.counts)
    }

    pub(crate) fn put(&mut self, guild: u64, now: u64, counts: Option<Counts>) -> Option<u64> {
        self.entries.retain(|entry| entry.guild != guild);
        let evicted = if self.entries.len() >= CAPACITY { self.entries.pop_front() } else { None };
        self.entries.push_back(Entry { guild, stored_at: now, counts });
        evicted.map(|entry| entry.guild)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GUILD: u64 = 200_000_000_000_000_001;

    #[test]
    fn formats_both_approximate_counts_and_keeps_real_zero() {
        let counts = Counts::read(
            r#"{"id":"200000000000000001","approximate_member_count":1250123,"approximate_presence_count":187}"#, GUILD,
        ).unwrap();
        assert_eq!(counts.title(), "≈ 1\u{202f}250\u{202f}123 membres · ≈ 187 en ligne");
        assert_eq!(Counts { members: 1, online: Some(0) }.title(), "≈ 1 membre · ≈ 0 en ligne");
    }

    #[test]
    fn requires_the_exact_guild_and_a_plausible_server_count() {
        for body in [
            "[]", "{", r#"{"id":"200000000000000002","approximate_member_count":1}"#,
            r#"{"id":"200000000000000001","approximate_member_count":"10"}"#,
            r#"{"id":"200000000000000001","approximate_member_count":-1}"#,
            r#"{"id":"200000000000000001","approximate_member_count":9007199254740992}"#,
        ] {
            assert_eq!(Counts::read(body, GUILD), None, "{body}");
        }
        let body = r#"{"id":"200000000000000001","approximate_member_count":1,"approximate_presence_count":2}"#;
        assert_eq!(Counts::read(body, GUILD).unwrap().title(), "≈ 1 membre");
        assert_eq!(Counts::read(&" ".repeat(MAX_REPLY_BYTES + 1), GUILD), None);
    }

    #[test]
    fn bounds_the_cache_and_expires_errors_earlier_than_real_counts() {
        let mut cache = Cache::default();
        let counts = Some(Counts { members: 12, online: None });
        assert_eq!(cache.put(1, 200, counts), None);
        assert_eq!(cache.put(2, 200, None), None);
        assert_eq!(cache.get(1, 199), None);
        assert_eq!(cache.get(1, 200 + VALID_FOR - 1), Some(counts));
        assert_eq!(cache.get(1, 200 + VALID_FOR), None);
        assert_eq!(cache.get(2, 200 + ABSENT_FOR - 1), Some(None));
        assert_eq!(cache.get(2, 200 + ABSENT_FOR), None);
        for guild in 3..=CAPACITY as u64 { assert_eq!(cache.put(guild, 200, counts), None); }
        assert_eq!(cache.put(CAPACITY as u64 + 1, 200, counts), Some(1));
        assert_eq!(cache.get(1, 200), None);
        assert_eq!(cache.get(2, 200), Some(None));
        assert_eq!(cache.put(2, 201, counts), None);
        assert_eq!(cache.get(2, 201), Some(counts));
        assert_eq!(cache.entries.len(), CAPACITY);
    }
}
