/* SPDX-License-Identifier: GPL-3.0-or-later */

use serde_json::Value;

pub(crate) const FILTER_TAG: u32 = 1;

// Owning the hook is the source of truth for the UI. Dropping it stops
// interception without generating any additional gateway traffic.
pub(crate) fn configure<H>(
    hook: &mut Option<H>,
    hide: bool,
    install: impl FnOnce() -> Option<H>,
) -> Result<(), &'static str> {
    if !hide {
        *hook = None;
    } else if hook.is_none() {
        *hook = Some(install().ok_or("Filtre de présence indisponible sur ce client.")?);
    }
    Ok(())
}

pub(crate) fn replacement(active: bool, tag: u32, op: u32, data: &str) -> Option<String> {
    // The host gives us only the frame's d object for opcode 3.
    if !active || tag != FILTER_TAG || op != 3 || data.len() > 65_536 {
        return None;
    }
    let mut payload: Value = serde_json::from_str(data).ok()?;
    let activities = payload.get_mut("activities")?.as_array_mut()?;
    let before = activities.len();
    activities.retain(|activity| {
        activity.get("type").and_then(Value::as_u64) != Some(2)
            || activity.get("name").and_then(Value::as_str) != Some("Spotify")
    });
    if activities.len() == before {
        return None;
    }
    serde_json::to_string(&payload).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ONLY_SPOTIFY: &str = r#"{"activities":[{"type":2,"name":"Spotify"}]}"#;

    #[test]
    fn keeps_other_listeners_games_custom_status_and_unknown_fields_in_order() {
        let input = json!({
            "status": "idle", "since": 1810000000000_u64, "afk": true,
            "extra": {"label": "Spotify", "id": 18_446_744_073_709_551_615_u64},
            "activities": [
                {"type": 2, "name": "Spotify", "details": "test", "sync_id": "track"},
                {"type": 0, "name": "Spotify"},
                {"type": 2, "name": "Other", "details": "Spotify"},
                {"type": 4, "name": "Custom Status", "state": "Spotify"},
                {"type": 2, "name": "Spotify", "timestamps": {"end": 42}},
                {"type": 2, "name": "Spotify Tools"},
                {"type": 2, "name": "spotify"},
                {"type": 2}, {"type": "2", "name": "Spotify"}, {}, null
            ]
        });
        let result = replacement(true, FILTER_TAG, 3, &input.to_string()).unwrap();
        let mut expected = input;
        let items = expected["activities"].as_array_mut().unwrap();
        items.remove(4);
        items.remove(0);
        assert_eq!(serde_json::from_str::<Value>(&result).unwrap(), expected);
        assert_eq!(replacement(true, FILTER_TAG, 3, &result), None);
    }

    #[test]
    fn last_spotify_entry_clears_the_array_without_dropping_the_frame() {
        assert_eq!(replacement(true, FILTER_TAG, 3, ONLY_SPOTIFY).as_deref(), Some(r#"{"activities":[]}"#));
    }

    #[test]
    fn inactive_unknown_tags_and_unrelated_opcodes_never_rewrite() {
        assert_eq!(replacement(false, FILTER_TAG, 3, ONLY_SPOTIFY), None);
        assert_eq!(replacement(true, 99, 3, ONLY_SPOTIFY), None);
        for op in [0, 1, 2, 4, 6, 8, 42] {
            assert_eq!(replacement(true, FILTER_TAG, op, ONLY_SPOTIFY), None);
        }
    }

    #[test]
    fn ordinary_malformed_and_oversized_payloads_stay_byte_identical() {
        for data in [
            "", "{", "null", "[]", "{}", r#"{"activities":null}"#, r#"{"activities":{}}"#,
            r#"{ "activities": [ { "type": 2, "name": "Other" } ], "status": "online" }"#,
            &format!("{}{}", " ".repeat(65_536), ONLY_SPOTIFY),
        ] {
            assert_eq!(replacement(true, FILTER_TAG, 3, data), None);
        }
    }

    #[test]
    fn toggling_owns_one_hook_and_installation_failure_cannot_claim_filtering() {
        use std::cell::Cell;
        struct Hook<'a>(&'a Cell<bool>);
        impl Drop for Hook<'_> {
            fn drop(&mut self) { self.0.set(true); }
        }
        let removed = Cell::new(false);
        let mut hook = None;
        configure(&mut hook, false, || unreachable!()).unwrap();
        assert!(configure(&mut hook, true, || None).is_err());
        assert!(hook.is_none());
        configure(&mut hook, true, || Some(Hook(&removed))).unwrap();
        configure(&mut hook, true, || unreachable!()).unwrap();
        assert!(hook.is_some() && !removed.get());
        configure(&mut hook, false, || unreachable!()).unwrap();
        assert!(hook.is_none() && removed.get());
    }
}
