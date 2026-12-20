/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;
use serde_json::Value;

pub struct Rules {
    pub hidden: [bool; 6],
    pub exceptions: BTreeSet<u64>,
    pub block_list: bool,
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

impl Rules {
    fn hide(&self, activity: &Value) -> bool {
        let Some(kind @ (0..=3 | 5)) = activity.get("type").and_then(Value::as_u64) else {
            return false;
        };
        let id = activity.get("application_id").and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()));
        if id.is_some_and(|id| self.exceptions.contains(&id)) {
            return self.block_list;
        }
        self.hidden[kind as usize]
    }

    pub fn filter(&self, data: &str) -> Option<String> {
        if !self.hidden.contains(&true) && (!self.block_list || self.exceptions.is_empty()) {
            return None;
        }
        let mut frame: Value = serde_json::from_str(data).ok()?;
        let items = frame.get_mut("activities")?.as_array_mut()?;
        let before = items.len();
        items.retain(|activity| !self.hide(activity));
        if before == items.len() {
            return None;
        }
        serde_json::to_string(&frame).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const INPUT: &str = r#"{"status":"idle","afk":true,"since":10,"activities":[{"type":0,"application_id":"1234"},{"type":2,"application_id":123,"name":"Spotify"},{"type":4,"state":"hello"},{"type":7},null]}"#;

    fn rules() -> Rules {
        Rules { hidden: [false; 6], block_list: false, exceptions: ids("123, 123\n42").unwrap() }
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
