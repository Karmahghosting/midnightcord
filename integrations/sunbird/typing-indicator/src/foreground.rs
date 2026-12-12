/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::activity::Scope;

const RECHECK_MS: u64 = 10_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Place {
    pub account: u64,
    pub channel: Option<u64>,
    pub guild: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) struct Lookup {
    pub place: Place,
    generation: u64,
}

struct Checked {
    place: Place,
    guild: Option<u64>,
    until: u64,
}

#[derive(Default)]
pub(crate) struct Foreground {
    checked: Option<Checked>,
    generation: u64,
}

impl Foreground {
    pub fn invalidate(&mut self) {
        self.checked = None;
        self.generation = self.generation.wrapping_add(1);
    }

    fn checked(&self, place: Place, now: u64) -> Option<&Checked> {
        self.checked.as_ref().filter(|saved| saved.place == place && now < saved.until)
    }

    pub fn lookup(&self, place: Place, now: u64) -> Option<Lookup> {
        if place.guild.is_some() || !place.channel.is_some_and(|id| id != 0) || self.checked(place, now).is_some() {
            return None;
        }
        Some(Lookup { place, generation: self.generation })
    }

    pub fn confirm(&mut self, lookup: Lookup, current: Option<Place>, guild: Option<u64>, now: u64) {
        if current == Some(lookup.place) && lookup.generation == self.generation {
            self.checked = Some(Checked { place: lookup.place, guild, until: now.saturating_add(RECHECK_MS) });
        }
    }

    pub fn scope(&self, place: Place, now: u64) -> Option<Scope> {
        let guild = place.guild.or_else(|| self.checked(place, now)?.guild)?;
        (guild != 0).then_some(Scope { account: place.account, guild })
    }
}

pub(crate) fn exact_guild(rows: &[Option<&str>]) -> Option<u64> {
    let [Some(id)] = rows else { return None };
    if id.is_empty() || id.len() > 20 || id.starts_with('0') || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    id.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHANNEL: u64 = 123456789012345678;
    const GUILD: u64 = 323456789012345678;
    const PLACE: Place = Place { account: 223456789012345678, channel: Some(CHANNEL), guild: None };

    #[test]
    fn stock_desktop_can_only_reuse_unexpired_cache_evidence_for_the_exact_place() {
        let mut foreground = Foreground::default();
        assert_eq!(foreground.scope(PLACE, 0), None);
        let lookup = foreground.lookup(PLACE, 0).unwrap();
        foreground.confirm(lookup, Some(PLACE), Some(GUILD), 1);
        assert_eq!(foreground.scope(PLACE, 1), Some(Scope { account: PLACE.account, guild: GUILD }));
        assert!(foreground.lookup(PLACE, 9_000).is_none());
        assert_eq!(foreground.scope(Place { channel: Some(CHANNEL + 1), ..PLACE }, 2), None);
        assert_eq!(foreground.scope(Place { account: PLACE.account + 1, ..PLACE }, 2), None);
        assert_eq!(foreground.scope(PLACE, 10_001), None);
        assert!(foreground.lookup(PLACE, 10_001).is_some());
    }

    #[test]
    fn rejects_late_account_and_channel_results_and_short_circuits_missing_or_native_context() {
        let mut foreground = Foreground::default();
        let lookup = foreground.lookup(PLACE, 0).unwrap();
        foreground.confirm(lookup, Some(Place { channel: Some(CHANNEL + 1), ..PLACE }), Some(GUILD), 1);
        assert_eq!(foreground.scope(PLACE, 1), None);

        foreground.invalidate();
        foreground.confirm(lookup, Some(PLACE), Some(GUILD), 2);
        assert_eq!(foreground.scope(PLACE, 2), None);
        assert!(foreground.lookup(Place { channel: None, ..PLACE }, 2).is_none());

        let native = Place { guild: Some(GUILD + 1), ..PLACE };
        assert_eq!(foreground.scope(native, 2), Some(Scope { account: PLACE.account, guild: GUILD + 1 }));
        assert!(foreground.lookup(native, 2).is_none());

        foreground.confirm(foreground.lookup(PLACE, 3).unwrap(), Some(PLACE), None, 3);
        assert_eq!(foreground.scope(PLACE, 4), None);
        assert!(foreground.lookup(PLACE, 4).is_none());
    }

    #[test]
    fn demands_one_exact_canonical_guild_result() {
        assert_eq!(exact_guild(&[Some("323456789012345678")]), Some(GUILD));
        for rows in [
            vec![], vec![None], vec![Some("0")], vec![Some("+13")], vec![Some("013")],
            vec![Some("18446744073709551616")], vec![Some("323456789012345678"), None],
        ] {
            assert_eq!(exact_guild(&rows), None);
        }
    }
}
