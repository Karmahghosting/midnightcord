/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeMap;

use serde_json::Value;

const MAX_USERS: usize = 512;
const MAX_ACTIVITIES: usize = 8;
const MAX_AGE: u64 = 10 * 60_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Scope {
    pub account: u64,
    pub guild: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Kind { Game, Stream, Music, Video, Competition, Spotify, Twitch }

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Game => "Jeu",
            Self::Stream => "Diffusion",
            Self::Music => "Écoute",
            Self::Video => "Vidéo",
            Self::Competition => "Compétition",
            Self::Spotify => "Spotify",
            Self::Twitch => "Twitch",
        }
    }

    fn special(self) -> bool { matches!(self, Self::Spotify | Self::Twitch) }
}

#[derive(PartialEq, Eq, Debug)]
pub(crate) struct Activity {
    pub kind: Kind,
    pub name: String,
    pub details: Option<String>,
    pub state: Option<String>,
    end: Option<u64>,
}

fn text(field: &Value) -> Option<String> {
    let value = field.as_str()?.trim();
    if value.is_empty() || value.len() > 512 || value.chars().count() > 128
        || value.contains("://") || value.chars().any(|c| c.is_control()
            || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
    {
        return None;
    }
    Some(value.to_owned())
}

impl Activity {
    fn read(value: &Value, now: u64) -> Option<Self> {
        let name = text(&value["name"])?;
        let kind = match (value["type"].as_u64()?, name.as_str()) {
            (1, "Twitch") => Kind::Twitch,
            (2, "Spotify") => Kind::Spotify,
            (0, _) => Kind::Game,
            (1, _) => Kind::Stream,
            (2, _) => Kind::Music,
            (3, _) => Kind::Video,
            (5, _) => Kind::Competition,
            _ => return None, // Including custom statuses.
        };
        let end = match &value["timestamps"]["end"] {
            Value::Null => None,
            raw => Some(raw.as_u64().filter(|end| *end > now)?),
        };
        Some(Self { kind, name, details: text(&value["details"]), state: text(&value["state"]), end })
    }

    pub fn title(&self) -> String {
        if self.kind.label() == self.name { self.name.clone() }
        else { format!("{} · {}", self.kind.label(), self.name) }
    }
}

struct Snapshot {
    seen: u64,
    items: Vec<Activity>,
}

#[derive(Default)]
pub(crate) struct Activities {
    pub scope: Option<Scope>,
    users: BTreeMap<u64, Snapshot>,
}

impl Activities {
    pub fn select(&mut self, next: Option<Scope>) -> bool {
        if self.scope == next { return false; }
        self.scope = next;
        self.users.clear();
        true
    }

    pub fn remove(&mut self, user: u64) -> bool { self.users.remove(&user).is_some() }

    pub fn retain(&mut self, allowed: impl Fn(u64) -> bool) {
        self.users.retain(|&user, _| allowed(user));
    }

    // Only keep the last displayed fields, never an activity history, assets,
    // application secrets, party identifiers or button URLs.
    pub fn apply(&mut self, scope: Scope, user: u64, event: &Value, now: u64) -> bool {
        if self.scope != Some(scope) || user == 0 || user == scope.account
            || event["guild_id"].as_str() != Some(&scope.guild.to_string())
            || event["user"]["id"].as_str() != Some(&user.to_string())
        {
            return false;
        }
        let Some(raw) = event["activities"].as_array() else { return self.remove(user) };
        if !matches!(event["status"].as_str(), Some("online" | "idle" | "dnd"))
            || !matches!(event["user"].get("bot"), None | Some(Value::Bool(false)))
        {
            return self.remove(user);
        }
        let mut items = Vec::new();
        for item in raw.iter().take(16).filter_map(|row| Activity::read(row, now)) {
            if !items.contains(&item) { items.push(item); }
            if items.len() == MAX_ACTIVITIES { break; }
        }
        if items.is_empty() { return self.remove(user); }
        if let Some(previous) = self.users.get_mut(&user) {
            if previous.items == items {
                previous.seen = now;
                return false;
            }
        } else if self.users.len() >= MAX_USERS {
            return false;
        }
        self.users.insert(user, Snapshot { seen: now, items });
        true
    }

    pub fn visible(&self, scope: Scope, user: u64, special_first: bool, now: u64) -> Vec<&Activity> {
        let Some(row) = self.users.get(&user) else { return Vec::new() };
        if self.scope != Some(scope) || now < row.seen || now - row.seen >= MAX_AGE {
            return Vec::new();
        }
        let mut items: Vec<_> = row.items.iter().filter(|item| item.end.is_none_or(|end| end > now)).collect();
        if special_first { items.sort_by_key(|item| !item.kind.special()); }
        items
    }

    pub fn expire(&mut self, now: u64) -> Vec<u64> {
        let mut changed = Vec::new();
        self.users.retain(|&user, row| {
            let count = row.items.len();
            row.items.retain(|item| now >= row.seen && now - row.seen < MAX_AGE && item.end.is_none_or(|end| end > now));
            if row.items.len() != count { changed.push(user); }
            !row.items.is_empty()
        });
        changed
    }
}

pub(crate) fn icons(items: &[&Activity]) -> Vec<Kind> {
    let mut result = Vec::new();
    for item in items {
        if !result.contains(&item.kind) { result.push(item.kind); }
        if result.len() == 3 { break; }
    }
    result
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use super::*;

    const HERE: Scope = Scope { account: 1, guild: 2 };
    const NOW: u64 = 1_800_000_000_000;

    fn start() -> (Activities, Value) {
        let mut cache = Activities::default();
        cache.select(Some(HERE));
        let event = json!({
            "guild_id": "2", "user": {"id": "3"}, "status": "online",
            "activities": [
                {"type": 0, "name": "Game"},
                {"type": 4, "name": "Custom Status", "state": "not an application"},
                {"type": 2, "name": "Spotify", "details": "Song", "timestamps": {"end": NOW + 1000}},
                {"type": 0, "name": "Game"},
                {"type": 1, "name": "Twitch"}, {"type": 3, "name": "Video"}
            ]
        });
        (cache, event)
    }

    #[test]
    fn native_order_or_special_first_is_stable_and_ignores_duplicates_and_statuses() {
        let (mut cache, event) = start();
        assert!(cache.apply(HERE, 3, &event, NOW));
        assert!(!cache.apply(HERE, 3, &event, NOW + 1));
        let names = |first| cache.visible(HERE, 3, first, NOW + 1).into_iter().map(Activity::title).collect::<Vec<_>>();
        assert_eq!(names(false), ["Jeu · Game", "Spotify", "Twitch", "Vidéo · Video"]);
        assert_eq!(names(true), ["Spotify", "Twitch", "Jeu · Game", "Vidéo · Video"]);
        assert_eq!(icons(&cache.visible(HERE, 3, true, NOW + 1)), [Kind::Spotify, Kind::Twitch, Kind::Game]);
        assert_eq!(cache.visible(HERE, 3, true, NOW + 1)[0].details.as_deref(), Some("Song"));
    }

    #[test]
    fn blocking_forgets_the_selected_user_until_a_new_event_arrives() {
        let (mut cache, mut event) = start();
        event["activities"] = json!([{"type":0,"name":"A"}, {"type":0,"name":"B"}]);
        assert!(cache.apply(HERE, 3, &event, NOW));
        event["user"]["id"] = json!("4");
        assert!(cache.apply(HERE, 4, &event, NOW));
        cache.retain(|id| id != 3);
        cache.retain(|_| true);
        assert!(cache.visible(HERE, 3, false, NOW).is_empty());
        assert_eq!(icons(&cache.visible(HERE, 4, false, NOW)), [Kind::Game]);
    }

    #[test]
    fn wrong_account_guild_or_user_never_replaces_a_row() {
        let (mut cache, mut event) = start();
        assert!(cache.apply(HERE, 3, &event, NOW));
        let other = Scope { account: 4, ..HERE };
        assert!(cache.visible(other, 3, false, NOW).is_empty());
        event["activities"] = json!([]);
        assert!(!cache.apply(other, 3, &event, NOW));
        assert!(!cache.apply(HERE, 4, &event, NOW));
        event["guild_id"] = json!("99");
        assert!(!cache.apply(HERE, 3, &event, NOW));
        assert_eq!(cache.visible(HERE, 3, false, NOW).len(), 4);
        cache.select(Some(other));
        cache.select(Some(HERE));
        assert!(cache.visible(HERE, 3, false, NOW).is_empty());
    }

    #[test]
    fn offline_bots_and_missing_activity_lists_clear_previously_visible_users() {
        for patch in [json!({"status":"offline"}), json!({"status":"invisible"}), json!({"activities":null}),
            json!({"user":{"id":"3","bot":true}}), json!({"activities":[]})] {
            let (mut cache, mut event) = start();
            cache.apply(HERE, 3, &event, NOW);
            event.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
            assert!(cache.apply(HERE, 3, &event, NOW));
            assert!(cache.visible(HERE, 3, true, NOW).is_empty());
        }
    }

    #[test]
    fn individual_end_times_and_cache_age_expire_even_before_the_next_tick() {
        let (mut cache, event) = start();
        cache.apply(HERE, 3, &event, NOW);
        assert!(cache.visible(HERE, 3, true, NOW - 1).is_empty());
        assert_eq!(cache.visible(HERE, 3, true, NOW + 1_000).len(), 3);
        assert_eq!(cache.expire(NOW + 1_000), [3]);
        assert!(cache.visible(HERE, 3, true, NOW + MAX_AGE).is_empty());
        assert_eq!(cache.expire(NOW + MAX_AGE), [3]);
        assert!(cache.users.is_empty());
    }

    #[test]
    fn strips_control_text_links_and_unsupported_rows_and_bounds_the_cache() {
        let (mut cache, mut event) = start();
        event["activities"] = json!([null, {"type":42,"name":"Unknown"}, {"type":0,"name":"a\nb"},
            {"type":2,"name":"Music","details":"https://hidden.invalid","state":"hidden\u{202e}"}]);
        assert!(cache.apply(HERE, 3, &event, NOW));
        let rows = cache.visible(HERE, 3, false, NOW);
        assert_eq!(rows.len(), 1);
        assert!(rows[0].details.is_none() && rows[0].state.is_none());
        for user in 3..600 {
            event["user"]["id"] = json!(user.to_string());
            cache.apply(HERE, user, &event, NOW);
        }
        assert_eq!(cache.users.len(), MAX_USERS);
    }
}
