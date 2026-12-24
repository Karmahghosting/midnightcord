/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;
use serde_json::Value;

#[derive(Default, PartialEq, Eq)]
pub struct Rules {
    pub hidden: [bool; 6],
    pub exceptions: BTreeSet<u64>,
    pub ignored: Games,
    pub names: BTreeSet<String>,
    pub block_list: bool,
}

fn application_id(value: &Value) -> Option<u64> {
    match value {
        Value::String(s) => s.parse::<u64>().ok().filter(|n| *n > 0 && n.to_string() == *s),
        Value::Number(n) => n.as_u64().filter(|n| *n > 0),
        _ => None,
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Game {
    pub id: Option<u64>,
    pub name: String,
}

impl Game {
    fn read(value: &Value) -> Option<Self> {
        let id = application_id(&value["application_id"]);
        if id.is_none() && !value["application_id"].is_null() { return None; }
        let name = value["name"].as_str()?.trim();
        if name.is_empty() || name.chars().count() > 128 || name.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        }) { return None; }
        Some(Self { id, name: name.to_owned() })
    }

    fn same(&self, other: &Self) -> bool {
        self.id == other.id && (self.id.is_some() || self.name.to_lowercase() == other.name.to_lowercase())
    }
}

const LIMIT: usize = 64;

#[derive(Clone, Default, PartialEq, Eq)]
pub struct Games(Vec<Game>);

impl Games {
    pub fn read(raw: Option<&str>) -> Option<Self> {
        let Some(raw) = raw else { return Some(Self::default()); };
        if raw.len() > 65536 { return None; }
        let value: Value = serde_json::from_str(raw).ok()?;
        let list = value.as_array()?;
        if list.len() > LIMIT { return None; }
        let mut games = Self::default();
        for item in list {
            let game = Game::read(item)?;
            if games.contains(&game) { return None; }
            games.0.push(game);
        }
        Some(games)
    }

    pub fn encode(&self) -> String {
        // Store snowflakes as strings so the host cannot round them.
        Value::Array(self.0.iter().map(|game| serde_json::json!({
            "application_id": game.id.map(|id| id.to_string()), "name": game.name
        })).collect()).to_string()
    }

    pub fn contains(&self, game: &Game) -> bool {
        self.0.iter().any(|item| item.same(game))
    }

    pub fn toggle(&self, game: &Game) -> Result<Self, &'static str> {
        let mut next = self.clone();
        if let Some(index) = self.0.iter().position(|item| item.same(game)) {
            next.0.remove(index);
        } else if self.0.len() < LIMIT {
            next.0.push(game.clone());
        } else {
            return Err("Maximum de 64 jeux masqués. Retire d’abord un jeu du filtre.");
        }
        Ok(next)
    }
}

#[derive(Default)]
pub struct Recent {
    games: Vec<Game>,
    generation: u64,
    shown: Vec<Game>,
}

impl Recent {
    // Keep only identifiers and names of games. No state, timestamps, links,
    // user details, custom statuses or full gateway payloads enter this list.
    fn record(&mut self, activities: &[Value]) {
        for game in activities.iter().filter(|a| a["type"].as_u64() == Some(0)).take(24) {
            let Some(game) = Game::read(game) else { continue; };
            self.games.retain(|entry| !entry.same(&game));
            self.games.insert(0, game);
            self.games.truncate(24);
        }
    }

    pub fn clear(&mut self) {
        self.games.clear();
        self.shown.clear();
    }

    pub fn refresh(&mut self, ignored: &Games) -> impl Iterator<Item = (String, &Game)> {
        self.generation = self.generation.wrapping_add(1);
        self.shown.clone_from(&ignored.0);
        self.shown.extend(self.games.iter().filter(|game| !ignored.contains(game)).cloned());
        let generation = self.generation;
        self.shown.iter().enumerate().map(move |(i, game)| (format!("game_{generation}_{i}"), game))
    }

    pub fn selected(&self, key: &str) -> Option<&Game> {
        let index = key.strip_prefix(&format!("game_{}_", self.generation))?.parse::<usize>().ok()?;
        self.shown.get(index)
    }
}

pub fn ids(input: &str) -> Result<BTreeSet<u64>, String> {
    let mut ids = BTreeSet::new();
    for token in input.split(|c: char| c == ',' || c.is_whitespace()).filter(|s| !s.is_empty()) {
        let id = token.parse::<u64>().ok().filter(|n| *n > 0 && n.to_string() == token)
            .ok_or("Identifiant d’application incorrect.")?;
        ids.insert(id);
        if ids.len() > 500 {
            return Err("Maximum de 500 applications.".into());
        }
    }
    Ok(ids)
}

// A local game without an application_id still has a display name. Keep
// delimiters literal except for newlines ("Papers, Please" is one title).
pub fn names(input: &str) -> Result<BTreeSet<String>, String> {
    let mut names = BTreeSet::new();
    for name in input.lines().map(str::trim).filter(|s| !s.is_empty()) {
        if name.chars().count() > 128 || name.chars().any(char::is_control) {
            return Err("Nom d’activité incorrect ou trop long (128 caractères maximum).".into());
        }
        names.insert(name.to_lowercase());
        if names.len() > 500 {
            return Err("Maximum de 500 noms d’activités.".into());
        }
    }
    Ok(names)
}

impl Rules {
    pub fn enabled(&self) -> bool {
        self.hidden.contains(&true) || !self.ignored.0.is_empty() || !self.names.is_empty()
            || (self.block_list && !self.exceptions.is_empty())
    }

    fn hide(&self, activity: &Value) -> bool {
        let Some(kind @ (0..=3 | 5)) = activity.get("type").and_then(Value::as_u64) else {
            return false;
        };
        let id = application_id(&activity["application_id"]);
        if id.is_some_and(|id| self.exceptions.contains(&id)) {
            return self.block_list;
        }
        let ignored = self.ignored.0.iter().any(|game| match game.id {
            Some(hidden) => id == Some(hidden),
            None => kind == 0 && activity["application_id"].is_null()
                && activity["name"].as_str().is_some_and(|name| game.name.to_lowercase() == name.trim().to_lowercase()),
        });
        self.hidden[kind as usize] || ignored || (!self.names.is_empty()
            && activity.get("name").and_then(Value::as_str)
                .is_some_and(|name| self.names.contains(&name.trim().to_lowercase())))
    }

    pub fn update(&self, data: &str, recent: Option<&mut Recent>) -> Option<String> {
        if recent.is_none() && !self.enabled() {
            return None;
        }
        let mut frame: Value = serde_json::from_str(data).ok()?;
        let items = frame.get_mut("activities")?.as_array_mut()?;
        if let Some(recent) = recent { recent.record(items); }
        if !self.enabled() { return None; }
        let before = items.len();
        items.retain(|activity| !self.hide(activity));
        if before == items.len() {
            return None;
        }
        serde_json::to_string(&frame).ok()
    }

    #[cfg(test)]
    fn filter(&self, data: &str) -> Option<String> {
        self.update(data, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const INPUT: &str = r#"{"status":"idle","afk":true,"since":10,"activities":[{"type":0,"application_id":"1234"},{"type":2,"application_id":123,"name":"Spotify"},{"type":4,"state":"hello"},{"type":7},null]}"#;

    fn rules() -> Rules {
        Rules { exceptions: ids("123, 123\n42").unwrap(), ..Rules::default() }
    }

    #[test]
    fn discovery_is_opt_in_and_only_remembers_game_names_and_ids_before_filtering() {
        let frame = json!({"activities": [
            {"type":0,"name":"Alpha","application_id":"123456789012345678","details":"private"},
            {"type":0,"name":"Beta","state":"private"},
            {"type":0,"name":"invalid","application_id":"01"},
            {"type":0,"name":"invalid\nline"},
            {"type":0,"name":"hidden\u{202e}"},
            {"type":0,"name":42}, null,
            {"type":4,"name":"Custom Status"}, {"type":2,"name":"Spotify"}
        ]}).to_string();
        let mut recent = Recent::default();
        let mut r = rules();
        assert!(r.update(&frame, None).is_none());
        assert_eq!(recent.refresh(&r.ignored).count(), 0);
        assert!(r.update(&frame, Some(&mut recent)).is_none());
        r.hidden[0] = true;
        assert!(r.update(&frame, Some(&mut recent)).is_some());
        let games: Vec<_> = recent.refresh(&r.ignored).map(|(_, game)| game.clone()).collect();
        assert_eq!(games, [
            Game { name: "Beta".into(), id: None },
            Game { name: "Alpha".into(), id: Some(123456789012345678) },
        ]);
        let saved = r.ignored.toggle(&games[1]).unwrap();
        assert!(!saved.encode().contains("private"));
        assert!(saved.encode().contains("\"123456789012345678\""));
        assert!(Games::read(Some(&saved.encode())).unwrap() == saved);
    }

    #[test]
    fn shown_actions_keep_their_target_until_refresh_and_expire_on_clear() {
        let mut recent = Recent::default();
        let r = rules();
        for id in 1..=30 {
            recent.record(&[json!({"type":0, "name":"game", "application_id":id})]);
        }
        let actions: Vec<_> = recent.refresh(&r.ignored).map(|(key, _)| key).collect();
        assert_eq!(actions.len(), 24);
        recent.record(&[json!({"type":0, "name":"other", "application_id":99})]);
        assert_eq!(recent.selected(&actions[0]).unwrap().id, Some(30));
        let saved = r.ignored.toggle(recent.selected(&actions[0]).unwrap()).unwrap();
        assert_eq!(recent.refresh(&saved).count(), 24);
        assert!(recent.selected(&actions[0]).is_none());
        let next = recent.refresh(&saved).next().unwrap().0;
        recent.clear();
        assert!(recent.selected(&next).is_none());
        assert_eq!(recent.refresh(&saved).count(), 1);
        assert!(recent.selected(&next).is_none());
    }

    #[test]
    fn persisted_filters_distinguish_game_ids_from_fallback_names_and_obey_manual_exceptions() {
        let alpha = Game { id: Some(123), name: "Alpha".into() };
        let beta = Game { id: None, name: "Beta".into() };
        let games = Games::default().toggle(&alpha).unwrap().toggle(&beta).unwrap();
        let mut r = Rules { ignored: games.clone(), ..rules() };
        assert!(r.enabled());
        assert!(!r.hide(&json!({"type":0,"name":"Alpha","application_id":"123"})));
        r.exceptions.clear();
        assert!(r.hide(&json!({"type":0,"name":"renamed","application_id":123})));
        assert!(!r.hide(&json!({"type":0,"name":"Alpha","application_id":456})));
        assert!(r.hide(&json!({"type":0,"name":"BETA"})));
        assert!(!r.hide(&json!({"type":0,"name":"Beta","application_id":"10"})));
        assert!(!r.hide(&json!({"type":2,"name":"Beta"})));
        assert!(!r.hide(&json!({"type":4,"name":"Alpha","application_id":123})));
        r.ignored = games.toggle(&alpha).unwrap().toggle(&beta).unwrap();
        assert!(!r.enabled());
    }

    #[test]
    fn malformed_or_oversized_saved_lists_are_never_silently_overwritten() {
        for raw in ["null", "{}", "bad", "[false]", r#"[{"name":"a","application_id":"0"}]"#,
            r#"[{"name":"a"},{"name":"A"}]"#, r#"[{"name":"a","application_id":1},{"name":"b","application_id":1}]"#] {
            assert!(Games::read(Some(raw)).is_none());
        }
        let mut games = Games::read(None).unwrap();
        for i in 1..=LIMIT {
            games = games.toggle(&Game { id: Some(i as u64), name: "Game".into() }).unwrap();
        }
        assert!(games.toggle(&Game { id: None, name: "Extra".into() }).is_err());
        assert!(Games::read(Some(&games.encode())).unwrap() == games);
    }

    #[test]
    fn named_activities_include_unregistered_games_without_hiding_similar_titles() {
        let r = Rules { names: names("Papers, Please\r\n  Café  \nCAFÉ\n").unwrap(), ..rules() };
        assert!(r.enabled());
        assert_eq!(r.names.len(), 2);
        let frame = json!({"status":"online","activities":[
            {"type":0,"name":"Papers, Please"},
            {"type":0,"name":"Papers, Please 2"},
            {"type":2,"name":"café","application_id":"15"},
            {"type":4,"name":"Café"},
            {"type":3,"state":"Café"}
        ]});
        let mut expected = frame.clone();
        let items = expected["activities"].as_array_mut().unwrap();
        items.remove(2);
        items.remove(0);
        assert_eq!(serde_json::from_str::<Value>(&r.filter(&frame.to_string()).unwrap()).unwrap(), expected);
    }

    #[test]
    fn explicit_ids_take_precedence_over_names_and_invalid_edits_are_rejected() {
        let r = Rules { names: names("spotify").unwrap(), ..rules() };
        assert!(r.filter(INPUT).is_none());
        assert!(Rules { block_list: true, ..r }.filter(INPUT).is_some());
        assert!(names("hello\0world").is_err());
        assert!(names(&"É".repeat(129)).is_err());
        assert!(names(&(1..=501).map(|id| id.to_string()).collect::<Vec<_>>().join("\n")).is_err());
        assert!(!Rules { names: names(" \n\t\n").unwrap(), ..rules() }.enabled());
    }

    #[test]
    fn exact_list_overrides_kind_and_keeps_status() {
        let filter = Rules { hidden: [true; 6], ..rules() };
        let value: Value = serde_json::from_str(&filter.filter(INPUT).unwrap()).unwrap();
        assert_eq!(value, json!({"status":"idle","afk":true,"since":10,"activities":[{"type":2,"application_id":123,"name":"Spotify"},{"type":4,"state":"hello"},{"type":7},null]}));
    }

    #[test]
    fn block_only_selected_applications() {
        let filter = Rules { block_list: true, ..rules() };
        let mut expected: Value = serde_json::from_str(INPUT).unwrap();
        expected["activities"].as_array_mut().unwrap().remove(1);
        assert_eq!(serde_json::from_str::<Value>(&filter.filter(INPUT).unwrap()).unwrap(), expected);
    }

    #[test]
    fn last_hidden_activity_clears_the_array() {
        for kind in [0, 1, 2, 3, 5] {
            let mut r = rules();
            r.hidden[kind] = true;
            assert_eq!(r.filter(&json!({"activities":[{"type":kind}]}).to_string()).unwrap(), r#"{"activities":[]}"#);
        }
    }

    #[test]
    fn no_replacement_if_unchanged_or_invalid() {
        assert!(rules().filter(INPUT).is_none());
        for frame in ["no", "{}", r#"{"activities":{}}"#, r#"{"activities":[{"type":4}]}"#] {
            assert!(Rules { hidden: [true;6], ..rules() }.filter(frame).is_none());
        }
    }

    #[test]
    fn validate_before_replacing_active_filters() {
        assert_eq!(rules().exceptions.len(), 2);
        for invalid in ["+12","0","2, 3D","0123", "18446744073709551616"] {
            assert!(ids(invalid).is_err());
        }
        assert!(ids(&(1..=501).map(|id| id.to_string()).collect::<Vec<_>>().join(",")).is_err());
    }
}
