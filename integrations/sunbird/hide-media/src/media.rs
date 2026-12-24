/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use serde_json::Value;

pub const MIN_ID: u64 = 10_000_000_000_000_000;
pub const LIMIT: usize = 1024;
const FIELDS: [&str; 5] = ["attachments", "embeds", "sticker_items", "stickers", "components"];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Target {
    pub owner: u64,
    pub channel: u64,
    pub message: u64,
}

pub fn account(current: Option<u64>, foreground: Option<u64>) -> Option<u64> {
    current.filter(|&id| id >= MIN_ID && foreground == Some(id))
}

fn id(text: &str) -> Option<u64> {
    let n: u64 = text.parse().ok()?;
    (n >= MIN_ID && text == n.to_string()).then_some(n)
}

// Keep identifiers only. The original arrays always come from Discord's next
// incoming version, so revealing a message cannot restore an outdated file.
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Hidden {
    pub owner: u64,
    entries: BTreeSet<(u64, u64)>,
}

impl Hidden {
    pub fn read(owner: u64, stored: Option<&str>) -> Option<Self> {
        if owner < MIN_ID { return None; }
        let mut hidden = Self { owner, entries: BTreeSet::new() };
        if let Some(raw) = stored {
            if raw.len() > 64 * 1024 { return None; }
            let (who, pairs): (String, Vec<(String, String)>) = serde_json::from_str(raw).ok()?;
            if id(&who)? != owner || pairs.len() > LIMIT { return None; }
            for (channel, message) in pairs {
                if !hidden.entries.insert((id(&channel)?, id(&message)?)) {
                    return None;
                }
            }
        }
        Some(hidden)
    }

    pub fn encode(&self) -> String {
        let pairs = self.entries.iter().map(|(channel, message)| {
            [channel.to_string(), message.to_string()]
        }).collect::<Vec<_>>();
        serde_json::json!([self.owner.to_string(), pairs]).to_string()
    }

    pub fn contains(&self, target: Target) -> bool {
        self.owner == target.owner && self.entries.contains(&(target.channel, target.message))
    }

    pub fn change(&mut self, target: Target, hide: bool) -> bool {
        if self.owner != target.owner || target.channel < MIN_ID || target.message < MIN_ID {
            return false;
        }
        let pair = (target.channel, target.message);
        if hide {
            self.entries.len() < LIMIT && self.entries.insert(pair)
        } else {
            self.entries.remove(&pair)
        }
    }

    pub fn is_empty(&self) -> bool { self.entries.is_empty() }
}

fn eligible(message: &Value) -> bool {
    // Voice messages, ephemeral or incomplete rows stay intact.
    let flags = match message.get("flags") {
        None => 0,
        Some(value) => match value.as_u64() {
            Some(flags) => flags,
            None => return false,
        },
    };
    flags & ((1 << 3) | (1 << 6) | (1 << 7) | (1 << 9) | (1 << 13) | (1 << 17)) == 0
        && message.get("type").is_none_or(|value| matches!(value.as_u64(), Some(0 | 19)))
        && ["deleted", "redacted"].iter().all(|key| {
            message.get(key).is_none_or(|value| value.is_null() || value.as_bool() == Some(false))
        })
        && message.get("deleted_at").is_none_or(Value::is_null)
}

// V2 puts the message text inside components. Keep text and controls intact,
// including the surrounding container's spoiler state. Work on a private copy
// so unknown component layouts never lead to a partially rewritten message.
fn filter_components(list: &mut Vec<Value>, inside_container: bool) -> Option<bool> {
    if !(1..=40).contains(&list.len()) { return None; }
    let mut changed = false;
    for mut item in std::mem::take(list) {
        match item["type"].as_u64()? {
            1 if item["components"].is_array() => {}
            10 if item["content"].is_string() => {}
            14 => {}
            9 => {
                let accessory = item["accessory"]["type"].as_u64()?;
                let text = item["components"].as_array_mut()?;
                if !(1..=3).contains(&text.len())
                    || text.iter().any(|row| row["type"] != 10 || !row["content"].is_string())
                {
                    return None;
                }
                match accessory {
                    2 => {}
                    11 => {
                        // Sections require an accessory. Keep their text as
                        // ordinary text displays in the same container.
                        list.append(text);
                        changed = true;
                        continue;
                    }
                    _ => return None,
                }
            }
            12 => {
                let items = item["items"].as_array()?;
                if !(1..=10).contains(&items.len()) || items.iter().any(|v| !v["media"]["url"].is_string()) {
                    return None;
                }
                changed = true;
                continue;
            }
            13 if item["file"]["url"].is_string() => {
                changed = true;
                continue;
            }
            17 if !inside_container => changed |= filter_components(item["components"].as_array_mut()?, true)?,
            _ => return None,
        }
        list.push(item);
    }
    if list.is_empty() {
        list.push(serde_json::json!({"type": 10, "content": "Médias masqués"}));
    }
    (list.len() <= 40).then_some(changed)
}

fn remove_media(message: &mut Value) -> Option<Vec<&'static str>> {
    if !eligible(message) { return None; }
    let mut keys = Vec::new();
    if message["flags"].as_u64().unwrap_or(0) & (1 << 15) != 0 {
        if !message["content"].is_null() && message["content"] != "" { return None; }
        if !filter_components(message["components"].as_array_mut()?, false)? { return Some(keys); }
        keys.push("components");
        if let Some(files) = message.get_mut("attachments").filter(|row| !row.is_null()) {
            let files = files.as_array_mut()?;
            if !files.iter().all(Value::is_object) { return None; }
            if !files.is_empty() {
                files.clear();
                keys.push("attachments");
            }
        }
        return Some(keys);
    }
    for key in FIELDS {
        let Some(value) = message.get_mut(key) else { continue };
        if value.is_null() { continue; }
        let list = value.as_array_mut()?;
        if list.is_empty() { continue; }
        if !list.iter().all(Value::is_object)
            || (key == "components" && list.iter().any(|row| row["type"].as_u64() != Some(1)))
        {
            return None;
        }
        list.clear();
        keys.push(key);
    }
    Some(keys)
}

// Only these fields will be written back through the borrowed host view.
// Work on a private copy first so unexpected data leaves the row untouched.
pub fn replacements(raw: &str, target: Target) -> Option<Vec<(&'static str, String)>> {
    if raw.len() > 256 * 1024 { return None; }
    let mut message: Value = serde_json::from_str(raw).ok()?;
    if id(message["id"].as_str()?)? != target.message
        || id(message["channel_id"].as_str()?)? != target.channel
        || id(message["author"]["id"].as_str()?)? == target.owner
    {
        return None;
    }
    let mut keys = remove_media(&mut message)?;
    if let Some(snapshots) = message.get_mut("message_snapshots").filter(|v| !v.is_null()) {
        let mut changed = false;
        for snapshot in snapshots.as_array_mut()? {
            let nested = snapshot.get_mut("message")?;
            if !nested.is_object() || nested.get("message_snapshots").is_some() { return None; }
            changed |= !remove_media(nested)?.is_empty();
        }
        if changed { keys.push("message_snapshots"); }
    }
    Some(keys.into_iter().map(|key| (key, message[key].to_string())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TARGET: Target = Target { owner: MIN_ID + 1, channel: MIN_ID + 2, message: MIN_ID + 3 };

    fn row() -> Value {
        json!({
            "id": TARGET.message.to_string(), "channel_id": TARGET.channel.to_string(),
            "author": {"id": (MIN_ID + 4).to_string()}, "content": "texte intact", "type": 19,
            "attachments": [{"filename":"test.png"}], "embeds": [{"title":"aperçu"}],
            "stickers": [{"id":"42"}], "sticker_items": [{"id":"42"}],
            "components": [{"type":1,"components":[{"type":2}]}], "reactions": [{"count":3}],
            "referenced_message": {"content":"réponse","attachments":[{"id":"43"}]}
        })
    }

    fn display(hidden: &Hidden, original: &Value) -> Value {
        let mut local = original.clone();
        if hidden.contains(TARGET) {
            for (key, value) in replacements(&original.to_string(), TARGET).unwrap() {
                local[key] = serde_json::from_str(&value).unwrap();
            }
        }
        local
    }

    #[test]
    fn hide_reload_reveal_uses_fresh_media_and_never_touches_other_fields() {
        let mut hidden = Hidden::read(TARGET.owner, None).unwrap();
        let mut incoming = row();
        assert_eq!(display(&hidden, &incoming), incoming);
        assert!(hidden.change(TARGET, true));
        let stored = hidden.encode();
        assert!(!stored.contains("test.png"));
        let mut loaded = Hidden::read(TARGET.owner, Some(&stored)).unwrap();
        let local = display(&loaded, &incoming);
        for key in FIELDS { assert_eq!(local[key], json!([])); }
        for key in ["id", "channel_id", "author", "content", "reactions", "referenced_message"] {
            assert_eq!(local[key], incoming[key]);
        }
        incoming["attachments"][0]["filename"] = json!("récent.png");
        assert!(loaded.change(TARGET, false));
        assert!(loaded.is_empty());
        assert_eq!(display(&loaded, &incoming), incoming);
    }

    #[test]
    fn a_forward_preserves_its_caption_and_metadata() {
        let mut incoming = row();
        incoming["message_snapshots"] = json!([{"other":17,"message":{
            "content":"légende","attachments":[{"id":"77"}],"embeds":[{"title":"aperçu"}]
        }}]);
        let mut hidden = Hidden::read(TARGET.owner, None).unwrap();
        hidden.change(TARGET, true);
        let local = display(&hidden, &incoming);
        assert_eq!(local["message_snapshots"], json!([{"other":17,"message":{
            "content":"légende","attachments":[],"embeds":[]
        }}]));
    }

    #[test]
    fn component_media_is_hidden_without_losing_text_spoilers_or_controls() {
        let mut hidden = Hidden::read(TARGET.owner, None).unwrap();
        hidden.change(TARGET, true);
        let mut incoming = row();
        incoming["flags"] = json!(1 << 15);
        incoming["content"] = json!("");
        let text = json!({"type":10,"id":2,"content":"Un texte intact"});
        let control = json!({"type":1,"components":[{"type":2,"label":"OK"}]});
        let gallery = json!({"type":12,"items":[{"media":{"url":"attachment://pic.png"}}]});
        incoming["components"] = json!([{"type":17,"spoiler":true,"components":[
            {"type":9,"components":[text],"accessory":{"type":11,"media":{"url":"attachment://pic.png"}}},
            gallery, control, {"type":13,"file":{"url":"attachment://note.pdf"}}
        ]}]);
        let local = display(&hidden, &incoming);
        assert_eq!(local["components"], json!([{"type":17,"spoiler":true,"components":[text,control]}]));
        assert_eq!(local["attachments"], json!([]));
        incoming["components"] = json!([gallery]);
        assert_eq!(display(&hidden, &incoming)["components"], json!([{"type":10,"content":"Médias masqués"}]));
        for invalid in [json!({"type":12,"items":[null]}), json!({"type":42}), json!({"type":17,"components":[]})] {
            incoming["components"] = json!([gallery,invalid]);
            assert!(replacements(&incoming.to_string(), TARGET).is_none());
        }
        incoming["components"] = json!([text, control]);
        assert_eq!(display(&hidden, &incoming), incoming);
    }

    #[test]
    fn no_cross_account_channel_or_message_and_no_unverified_owner() {
        let mut hidden = Hidden::read(TARGET.owner, None).unwrap();
        hidden.change(TARGET, true);
        for target in [
            Target { owner: MIN_ID + 5, ..TARGET },
            Target { channel: MIN_ID + 5, ..TARGET },
            Target { message: MIN_ID + 5, ..TARGET },
        ] {
            assert!(!hidden.contains(target));
        }
        let stored = hidden.encode();
        assert!(Hidden::read(MIN_ID + 5, Some(&stored)).is_none());
        assert!(Hidden::read(TARGET.owner, Some("[]")).is_none());
        assert_eq!(account(Some(TARGET.owner), Some(TARGET.owner)), Some(TARGET.owner));
        for other in [Some(0), Some(MIN_ID + 5), None] {
            assert_eq!(account(Some(TARGET.owner), other), None);
        }
    }

    #[test]
    fn own_messages_incomplete_data_and_component_text_pass_through() {
        for (key, invalid) in [
            ("author", json!({"id":TARGET.owner.to_string()})), ("author", Value::Null),
            ("flags", json!(1 << 15)), ("redacted", json!(true)), ("attachments", json!("bad")),
            ("components", json!([{"type":10,"content":"texte"}])), ("type", json!(24)),
            ("message_snapshots", json!([{"message":null}])), ("channel_id", json!("1")),
        ] {
            let mut input = row();
            input[key] = invalid;
            assert!(replacements(&input.to_string(), TARGET).is_none());
        }
    }

    #[test]
    fn bound_never_displaces_another_choice_and_removal_still_works() {
        let mut hidden = Hidden::read(TARGET.owner, None).unwrap();
        for n in 0..LIMIT {
            assert!(hidden.change(Target { message: TARGET.message + n as u64, ..TARGET }, true));
        }
        assert!(!hidden.change(Target { message: u64::MAX, ..TARGET }, true));
        assert_eq!(Hidden::read(TARGET.owner, Some(&hidden.encode())).unwrap(), hidden);
        assert!(hidden.change(TARGET, false));
    }
}
