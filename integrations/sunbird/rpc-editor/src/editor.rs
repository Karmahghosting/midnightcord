/* SPDX-License-Identifier: GPL-3.0-or-later */

use serde_json::Value;

pub(crate) const TAG: u32 = 1;
const MAX_BODY: usize = 4_000; // Leave room for Discord's frame envelope.
const FIELDS: [&str; 3] = ["name", "details", "state"];
const CAPTIONS: [&str; 2] = ["large_text", "small_text"];
const IMAGE_KEYS: [&str; 2] = ["large_image", "small_image"];
const IMAGE_LINKS: [&str; 2] = ["large_url", "small_url"];

#[derive(Default)]
pub(crate) struct Images {
    pub sources: [String; 2],
    pub captions: [String; 2],
    pub hide: bool,
}

pub(crate) struct Rule {
    application: String,
    category: Option<u64>,
    stream: Option<String>,
    fields: [String; 3],
    hide_times: bool,
    images: Images,
}

pub(crate) struct Rules(Vec<Rule>);

fn plain(text: &str) -> bool {
    text.len() <= 512 && text.chars().count() <= 128
        && !text.chars().any(|c| c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        && !text.contains("://") && !text.to_ascii_lowercase().contains("discord.gg/")
}

// Neither URL is fetched by this plugin. Only literal HTTPS URLs may be
// published. Never interpolate a game title or state into a remote URL.
fn https(url: &str) -> Option<(&str, &str)> {
    if url.len() > 512 || !url.bytes().all(|c| c.is_ascii_graphic() && !b"\\<>\"'`".contains(&c)) {
        return None;
    }
    let (host, path) = url.strip_prefix("https://")?.split_once('/')?;
    if host.len() > 253 || !host.contains('.') || path.is_empty() || host.split('.').any(|label| {
        !(1..=63).contains(&label.len()) || label.starts_with('-') || label.ends_with('-')
            || !label.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    }) { return None; }
    Some((host, path))
}

fn stream_url(url: &str) -> bool {
    let Some((host, path)) = https(url) else { return false; };
    let host = host.to_ascii_lowercase();
    let path = path.trim_end_matches('/');
    let identifier = |value: &str| !value.is_empty()
        && value.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'));
    match host.strip_prefix("www.").unwrap_or(&host) {
        "twitch.tv" => identifier(path),
        "youtube.com" => {
            if let Some(video) = path.strip_prefix("watch?v=") {
                return identifier(video.split('&').next().unwrap_or_default());
            }
            let path = path.strip_suffix("/live").unwrap_or(path);
            ["@", "live/", "channel/", "c/", "user/"].iter().any(|prefix| {
                path.strip_prefix(prefix).is_some_and(identifier)
            })
        }
        _ => false,
    }
}

fn asset_key(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128
        && value.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
}

fn variable(key: &str) -> bool {
    FIELDS.contains(&key) || CAPTIONS.contains(&key) || IMAGE_KEYS.contains(&key)
}

fn image_template(source: &str) -> bool {
    if source.is_empty() { return true; }
    if https(source).is_some() {
        return !FIELDS.into_iter().chain(CAPTIONS).chain(IMAGE_KEYS)
            .any(|key| source.contains(&format!(":{key}:")));
    }
    if !plain(source) { return false; }
    let mut rest = source;
    while let Some((prefix, after)) = rest.split_once(':') {
        let Some((key, tail)) = after.split_once(':') else { return false; };
        if !variable(key) || (!prefix.is_empty() && !asset_key(prefix)) { return false; }
        rest = tail;
    }
    rest.is_empty() || asset_key(rest)
}

fn image_value(template: &str, activity: &Value) -> Option<String> {
    if https(template).is_some() { return Some(template.to_owned()); }
    // Swapping existing Discord image slots is safe even if their values
    // are proxy paths. A different field may only provide a simple key.
    if let Some(key) = template.strip_prefix(':').and_then(|s| s.strip_suffix(':'))
        && IMAGE_KEYS.contains(&key)
    {
        let source = activity["assets"][key].as_str()?;
        if https(source).is_some() || (source.starts_with("mp:") && source.len() <= 512
            && source.bytes().all(|c| c.is_ascii_graphic() && c != b'\\')) {
            return Some(source.to_owned());
        }
    }
    substitute(template, activity).filter(|key| asset_key(key))
}

fn substitute(template: &str, activity: &Value) -> Option<String> {
    let mut value = String::new();
    let mut rest = template;
    // Read each token from the original activity once. A title which contains
    // another token must never trigger a second expansion.
    while let Some((before, after)) = rest.split_once(':') {
        value.push_str(before);
        if let Some((key, tail)) = after.split_once(':') && variable(key) {
            let source = if !FIELDS.contains(&key) {
                let assets = &activity["assets"];
                if !assets.is_null() && !assets.is_object() { return None; }
                assets
            } else { activity };
            let field = match &source[key] {
                Value::Null => "",
                Value::String(text) if plain(text) => text,
                _ => return None,
            };
            value.push_str(field);
            rest = tail;
        } else {
            value.push(':');
            rest = after;
        }
        if value.len() > 512 { return None; }
    }
    value.push_str(rest);
    let trimmed = value.trim();
    (!trimmed.is_empty() && plain(trimmed)).then(|| trimmed.to_owned())
}

impl Images {
    fn enabled(&self) -> bool {
        self.hide || self.captions.iter().chain(&self.sources).any(|text| !text.is_empty())
    }

    fn edit(&self, original: &Value, edited: &mut Value) -> Option<()> {
        if !self.enabled() { return Some(()); }
        if edited["assets"].is_null() {
            if self.hide || self.sources.iter().all(|s| s.is_empty() || s == "null") { return Some(()); }
            edited["assets"] = Value::Object(Default::default());
        }
        let assets = edited.get_mut("assets")?.as_object_mut()?;
        if assets.is_empty() && self.sources.iter().all(String::is_empty) { return Some(()); }
        for i in 0..2 {
            let (image, key, link) = (IMAGE_KEYS[i], CAPTIONS[i], IMAGE_LINKS[i]);
            let source = &self.sources[i];
            let template = &self.captions[i];
            if self.hide || source == "null" {
                for field in [image, key, link] {
                    if assets.get(field).is_some_and(|v| !v.is_null() && !v.is_string()) { return None; }
                    assets.remove(field);
                }
                continue;
            }
            if !source.is_empty() {
                if assets.get(image).is_some_and(|v| !v.is_null() && !v.is_string()) { return None; }
                assets.insert(image.to_owned(), image_value(source, original)?.into());
            }
            if template.is_empty() { continue; }
            match assets.get(image) {
                None | Some(Value::Null) => continue,
                Some(Value::String(value)) if !value.trim().is_empty() => {}
                _ => return None,
            }
            match &original["assets"][key] {
                Value::Null => {}
                Value::String(text) if plain(text) => {}
                _ => return None,
            }
            if template == "null" {
                assets.remove(key);
            } else {
                assets.insert(key.to_owned(), substitute(template, original)?.into());
            }
        }
        if assets.is_empty() { edited.as_object_mut()?.remove("assets"); }
        Some(())
    }
}

fn snowflake(id: &str) -> bool {
    (17..=20).contains(&id.len()) && !id.starts_with('0')
        && id.bytes().all(|byte| byte.is_ascii_digit()) && id.parse::<u64>().is_ok()
}

impl Rule {
    pub fn new(
        application: &str, kind: &str, fields: [String; 3], hide_times: bool, mut images: Images, stream: &str,
    ) -> Result<Self, &'static str> {
        let application = application.trim();
        if !snowflake(application) {
            return Err("Indique un identifiant d’application de 17 à 20 chiffres.");
        }
        let category = match kind {
            "keep" => None,
            "0" => Some(0),
            "1" => Some(1),
            "2" => Some(2),
            "3" => Some(3),
            "5" => Some(5),
            _ => return Err("Type d’activité incorrect."),
        };
        let stream = match (category, stream.trim()) {
            (Some(1), url) if stream_url(url) => Some(url.to_owned()),
            (Some(1), _) => return Err("Indique un lien HTTPS de diffusion Twitch ou YouTube."),
            (_, "") => None,
            _ => return Err("Sélectionne le type Diffuse ou efface le lien de diffusion."),
        };
        if !fields.iter().chain(&images.captions).all(|text| plain(text)) {
            return Err("Utilise du texte simple sans liens, limité à 128 caractères par champ.");
        }
        let fields = fields.map(|text| text.trim().to_owned());
        if fields[0] == "null" { return Err("Le nom de l’application doit rester visible."); }
        images.captions = images.captions.map(|text| text.trim().to_owned());
        images.sources = images.sources.map(|text| text.trim().to_owned());
        if !images.hide && !images.sources.iter().all(|source| image_template(source)) {
            return Err("Indique une clé d’image, une variable ou une adresse HTTPS avec un chemin.");
        }
        if category.is_none() && !hide_times && !images.enabled() && fields.iter().all(String::is_empty) {
            return Err("Choisis au moins une modification à appliquer.");
        }
        Ok(Self { application: application.to_owned(), category, stream, fields, hide_times, images })
    }

    fn edit(&self, original: &Value) -> Option<Value> {
        let id = original.get("application_id")?;
        let matches = match id {
            Value::String(id) => id == &self.application,
            Value::Number(id) => id.as_u64()?.to_string() == self.application,
            _ => false,
        };
        if !matches { return None; }
        let kind @ (0..=3 | 5) = original.get("type")?.as_u64()? else { return None };
        let name = original.get("name")?.as_str()?;
        if name.trim().is_empty() || (kind == 2 && name == "Spotify") || !original["sync_id"].is_null() {
            return None;
        }
        let mut edited = original.clone();
        let fields = edited.as_object_mut()?;
        if let Some(stream) = &self.stream {
            if !original["url"].is_null() && !original["url"].is_string() { return None; }
            fields.insert("type".to_owned(), 1.into());
            fields.insert("url".to_owned(), stream.clone().into());
        } else if let Some(category) = self.category && kind != 1 && original["url"].is_null() {
            fields.insert("type".to_owned(), category.into());
        }
        for (key, template) in FIELDS.into_iter().zip(&self.fields) {
            if template.is_empty() { continue; }
            match &original[key] {
                Value::Null => {}
                Value::String(text) if plain(text) => {}
                _ => return None,
            }
            if template == "null" {
                fields.remove(key);
            } else {
                fields.insert(key.to_owned(), substitute(template, original)?.into());
            }
        }
        if self.hide_times {
            match &original["timestamps"] {
                Value::Object(times) if times.iter().all(|(key, value)| {
                    matches!(key.as_str(), "start" | "end") && value.is_u64()
                }) => { fields.remove("timestamps"); }
                Value::Null => {}
                _ => return None,
            }
        }
        self.images.edit(original, &mut edited)?;
        (edited != *original).then_some(edited)
    }
}

impl Rules {
    pub fn new(rules: Vec<Rule>) -> Result<Self, &'static str> {
        if rules.is_empty() { return Err("Active au moins une application."); }
        for (index, rule) in rules.iter().enumerate() {
            if rules[..index].iter().any(|previous| previous.application == rule.application) {
                return Err("Une seule règle peut être active par application.");
            }
        }
        Ok(Self(rules))
    }

    pub fn replacement(&self, tag: u32, op: u32, data: &str) -> Option<String> {
        // Only the d object of an existing PresenceUpdate is supplied by Sunbird.
        if tag != TAG || op != 3 || data.len() > MAX_BODY { return None; }
        let mut body: Value = serde_json::from_str(data).ok()?;
        let activities = body.get_mut("activities")?.as_array_mut()?;
        let mut changed = false;
        for activity in activities {
            if let Some(edited) = self.0.iter().find_map(|rule| rule.edit(activity)) {
                *activity = edited;
                changed = true;
            }
        }
        if !changed { return None; }
        let replacement = serde_json::to_string(&body).ok()?;
        (replacement.len() <= MAX_BODY).then_some(replacement)
    }
}

const MAX_DETECTED: usize = 8;
const SPOTIFY: u64 = 16 | 32;

pub(crate) fn running(tag: u32, op: u32, data: &str) -> Option<Vec<(String, String)>> {
    if tag != TAG || op != 3 || data.len() > MAX_BODY { return None; }
    let body: Value = serde_json::from_str(data).ok()?;
    let mut found: Vec<(String, String)> = Vec::new();
    for activity in body.get("activities")?.as_array()? {
        let flags = activity.get("flags").and_then(Value::as_u64).unwrap_or(0);
        let (Some(id), Some(name)) = (
            activity.get("application_id").and_then(Value::as_str),
            activity.get("name").and_then(Value::as_str),
        ) else { continue };
        if flags & SPOTIFY == SPOTIFY || !snowflake(id) || !plain(name) || name.is_empty()
            || found.iter().any(|(known, _)| known == id) { continue; }
        found.push((id.to_owned(), name.to_owned()));
        if found.len() == MAX_DETECTED { break; }
    }
    Some(found)
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use super::*;

    const APP: &str = "111111111111111111";
    const OTHER: &str = "111111111111111112";

    fn rule(kind: &str, values: [&str; 3], times: bool) -> Rule {
        Rule::new(APP, kind, values.map(str::to_owned), times, Images::default(), "").unwrap()
    }

    fn activity() -> Value {
        json!({
            "name": "Demo", "application_id": APP, "type": 0, "details": "Map", "state": "Round",
            "timestamps": { "start": 1810000000000_u64 }, "flags": 3,
            "assets": { "large_image": "key", "large_text": "Label" },
            "party": { "id": "test", "size": [2, 4] }, "secrets": { "join": "fixture" },
            "buttons": [{"label": "Help", "url": "https://example.invalid/path"}],
            "metadata": {"button_urls": ["https://example.invalid/path"]}
        })
    }

    #[test]
    fn only_selected_fields_on_the_matching_application_change() {
        let rule = Rules::new(vec![rule("3", ["", ":name: • :state:", "null"], true)]).unwrap();
        let mut response = json!({
            "status":"idle","afk":true,"since":1810000000000_u64,
            "extra":{"id":18_446_744_073_709_551_615_u64},
            "activities":[
                {"type":4, "name":"Custom Status", "state":"unchanged", "application_id":APP},
                activity(), {"type":2, "name":"Other", "application_id":OTHER}, null
            ]
        });
        let result = rule.replacement(TAG, 3, &response.to_string()).unwrap();
        let fields = response["activities"][1].as_object_mut().unwrap();
        fields.insert("type".to_owned(), 3.into());
        fields.insert("details".to_owned(), "Demo • Round".into());
        fields.remove("state");
        fields.remove("timestamps");
        assert_eq!(serde_json::from_str::<Value>(&result).unwrap(), response);
    }

    #[test]
    fn substitutions_are_single_pass_and_read_the_original_activity() {
        let rule = rule("keep", ["New", ":name::state:", ":details:"], false);
        let mut original = activity();
        original["name"] = json!(":details:");
        original["application_id"] = json!(111111111111111111_u64);
        let edited = rule.edit(&original).unwrap();
        assert_eq!(edited["name"], "New");
        assert_eq!(edited["details"], ":details:Round");
        assert_eq!(edited["state"], "Map");
        assert_eq!(edited["timestamps"], original["timestamps"]);
    }

    fn image_rule(captions: [&str; 2], hide: bool) -> Rule {
        Rule::new(APP, "keep", Default::default(), false,
            Images { captions: captions.map(str::to_owned), hide, ..Images::default() }, "").unwrap()
    }

    fn with_images(sources: [&str; 2], captions: [&str; 2]) -> Result<Rule, &'static str> {
        Rule::new(APP, "keep", Default::default(), false, Images {
            sources: sources.map(str::to_owned), captions: captions.map(str::to_owned), hide: false,
        }, "")
    }

    #[test]
    fn creates_images_with_captions_and_can_remove_only_one_slot_and_its_link() {
        let mut original = activity();
        original.as_object_mut().unwrap().remove("assets");
        let url = "https://images.example.test/banner.webp?size=128";
        let rule = with_images([url, "badge_:state:"], [":name:", ":details:"]).unwrap();
        let mut result = rule.edit(&original).unwrap();
        original["assets"] = json!({
            "large_image": url, "large_text": "Demo", "small_image": "badge_Round", "small_text": "Map"
        });
        assert_eq!(result, original);
        result["assets"]["large_url"] = json!("https://example.test/link");
        result["assets"]["extra"] = json!(17);
        let remove = with_images(["null", ""], ["ignored", ""]).unwrap();
        assert_eq!(remove.edit(&result).unwrap()["assets"],
            json!({"small_image": "badge_Round", "small_text": "Map", "extra": 17}));
    }

    #[test]
    fn image_swaps_are_simultaneous_and_templates_never_build_remote_urls_from_activity_text() {
        let mut original = activity();
        original["assets"]["small_image"] = json!("icon");
        let swap = with_images([":small_image:", ":large_image:"], [":large_image:", ":small_image:"]).unwrap();
        assert_eq!(swap.edit(&original).unwrap()["assets"], json!({
            "large_image":"icon", "small_image":"key", "large_text":"key", "small_text":"icon"
        }));
        original["assets"]["small_image"] = json!("mp:external/image/https/example.test/icon.png");
        let swap = with_images([":small_image:", ":large_image:"], ["", ""]).unwrap();
        assert_eq!(swap.edit(&original).unwrap()["assets"]["large_image"], original["assets"]["small_image"]);
        for value in ["javascript:alert(1)", "http://example.test/icon", "https://user@example.test/icon",
            "https://example.test/:state:", "https://example.test/icon\nline", "https://example.test\\bad/one",
            "https://invalid/path", ":unknown:", "broken:details", &"a".repeat(513)]
        {
            assert!(with_images([value, ""], ["", ""]).is_err(), "{value}");
        }
        original["state"] = json!("https://example.test/icon");
        assert!(with_images(["key2", ":state:"], ["foo", ""]).unwrap().edit(&original).is_none());
    }

    #[test]
    fn streams_require_an_explicit_twitch_or_youtube_target_and_leave_buttons_alone() {
        let stream = |url| Rule::new(APP, "1", Default::default(), false, Images::default(), url);
        for url in ["https://www.twitch.tv/demo_1", "https://youtube.com/watch?v=abcd-ef",
            "https://www.youtube.com/@demo/live", "https://youtube.com/live/abc"] {
            let rule = stream(url).unwrap();
            let mut original = activity();
            let result = rule.edit(&original).unwrap();
            original["type"] = json!(1);
            original["url"] = json!(url);
            assert_eq!(result, original);
            original["url"] = json!("https://twitch.tv/old");
            assert_eq!(rule.edit(&original).unwrap(), result);
            assert!(Rule::new(APP, "keep", Default::default(), false, Images::default(), url).is_err());
        }
        for url in ["", "https://twitch.tv/", "http://twitch.tv/test", "https://twitch.tv.example.test/test",
            "https://twitch.tv@example.test/foo", "https://youtube.com/redirect?q=https://example.test",
            "https://www.youtube.com/watch?v=", "https://twitch.tv/:state:", "https://twitch.tv/test\nfoo"]
        {
            assert!(stream(url).is_err(), "{url}");
        }
    }

    #[test]
    fn independent_application_rules_are_validated_together() {
        let first = || rule("3", ["First", "", ""], false);
        assert!(Rules::new(vec![]).is_err());
        assert!(Rules::new(vec![first(), first()]).is_err());
        let second = Rule::new(OTHER, "keep", ["Second", "", ""].map(str::to_owned),
            false, Images::default(), "").unwrap();
        let rules = Rules::new(vec![first(), second]).unwrap();
        let mut body = json!({"activities": [activity(), activity(), activity()]});
        body["activities"][1]["application_id"] = json!(OTHER);
        body["activities"][2]["application_id"] = json!("555555555555555555");
        let result = rules.replacement(TAG, 3, &body.to_string()).unwrap();
        body["activities"][0]["name"] = json!("First");
        body["activities"][0]["type"] = json!(3);
        body["activities"][1]["name"] = json!("Second");
        assert_eq!(serde_json::from_str::<Value>(&result).unwrap(), body);
    }

    #[test]
    fn captions_read_original_fields_once_and_preserve_image_sources_and_links() {
        let mut original = activity();
        original["assets"]["large_url"] = json!("https://example.invalid/large");
        original["assets"]["small_image"] = json!("other");
        original["assets"]["small_text"] = json!(":name:");
        let rule = Rule::new(APP, "keep", ["New", ":large_text:", ""].map(str::to_owned), false,
            Images { captions: [":small_text: :name:", ":large_text: :details:"].map(str::to_owned), ..Images::default() }, "").unwrap();
        let result = rule.edit(&original).unwrap();
        original["name"] = json!("New");
        original["details"] = json!("Label");
        original["assets"]["large_text"] = json!(":name: Demo");
        original["assets"]["small_text"] = json!("Label Map");
        assert_eq!(result, original);
    }

    #[test]
    fn null_removes_one_caption_and_missing_images_never_get_a_caption() {
        let mut original = activity();
        let result = image_rule([" null ", "unused"], false).edit(&original).unwrap();
        original["assets"].as_object_mut().unwrap().remove("large_text");
        assert_eq!(result, original);
        assert!(image_rule(["", "unused"], false).edit(&original).is_none());
        original.as_object_mut().unwrap().remove("assets");
        assert!(image_rule(["test", "test"], false).edit(&original).is_none());
        assert!(image_rule(["", ""], true).edit(&original).is_none());
    }

    #[test]
    fn hide_images_has_priority_without_changing_other_fields_or_other_apps() {
        let rule = Rules::new(vec![image_rule(["large", "small"], true)]).unwrap();
        let mut stream = activity();
        stream["type"] = json!(1);
        stream["url"] = json!("https://example.invalid/live");
        stream["assets"] = json!({
            "large_image": "key", "large_text": "label", "large_url": "https://example.invalid/large",
            "small_image": "icon", "small_text": "badge", "small_url": "https://example.invalid/small",
            "extra": {"unchanged": true}
        });
        let mut other = activity();
        other["application_id"] = json!(OTHER);
        let mut spotify = activity();
        spotify["name"] = json!("Spotify");
        spotify["type"] = json!(2);
        let mut body = json!({"activities": [stream, other, spotify, activity()]});
        let replacement = rule.replacement(TAG, 3, &body.to_string()).unwrap();
        body["activities"][0]["assets"] = json!({"extra":{"unchanged":true}});
        body["activities"][3].as_object_mut().unwrap().remove("assets");
        assert_eq!(serde_json::from_str::<Value>(&replacement).unwrap(), body);
    }

    #[test]
    fn malformed_assets_or_unsafe_captions_cancel_the_activity_edit() {
        let rule = Rule::new(APP, "2", Default::default(), true,
            Images { captions: [":large_text::large_text:", ""].map(str::to_owned), ..Images::default() }, "").unwrap();
        for assets in [
            json!(false), json!([]), json!({"large_image":3}),
            json!({"large_image":"key","large_text":true}),
            json!({"large_image":"key","large_text":"a".repeat(65)}),
            json!({"large_image":"key","large_text":"https://example.invalid/"}),
            json!({"large_image":"key","large_text":"line\nbreak"}),
        ] {
            let mut original = activity();
            original["assets"] = assets;
            assert!(rule.edit(&original).is_none());
        }
        let mut malformed = activity();
        malformed["assets"]["small_image"] = json!([]);
        assert!(image_rule(["", ""], true).edit(&malformed).is_none());
        for text in ["  ", "bad\ntext", "https://example.invalid", "discord.gg/test", &"a".repeat(129)] {
            let images = Images { captions: ["", text].map(str::to_owned), ..Images::default() };
            assert!(Rule::new(APP, "keep", Default::default(), false, images, "").is_err());
        }
    }

    #[test]
    fn invalid_ids_targets_and_noop_settings_never_enable_a_rule() {
        for app in ["", "+11111111111111111", "01111111111111111", "111", "18446744073709551616", "11111111111111111a"] {
            assert!(Rule::new(app, "2", Default::default(), false, Images::default(), "").is_err());
        }
        for kind in ["1", "4", "6", "none", "-1"] {
            assert!(Rule::new(APP, kind, Default::default(), false, Images::default(), "").is_err());
        }
        for text in ["", "  ", "null", "https://example.invalid", "unsafe\ntext", "hidden\u{202e}", &"a".repeat(129)] {
            assert!(Rule::new(APP, "keep", [text, "", ""].map(str::to_owned), false, Images::default(), "").is_err());
        }
        assert!(rule("keep", ["Demo", "", ""], false).edit(&activity()).is_none());
    }

    #[test]
    fn unknown_and_synchronized_activities_are_untouched() {
        let rule = rule("5", ["New", "", ""], true);
        for patch in [
            json!({"application_id":null}), json!({"application_id":OTHER}), json!({"application_id":"0111111111111111111"}),
            json!({"type":4}), json!({"type":"0"}), json!({"type":6}), json!({"name":null}),
            json!({"type":2,"name":"Spotify"}), json!({"sync_id":"track"}),
            json!({"timestamps":{"link":"https://example.invalid/time"}}),
        ] {
            let mut original = activity();
            original.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
            assert!(rule.edit(&original).is_none());
        }
    }

    #[test]
    fn stream_text_edits_keep_the_existing_url_and_protect_text_links() {
        let mut stream = activity();
        stream["type"] = json!(1);
        stream["url"] = json!("https://example.invalid/live");
        let rule = rule("3", ["", "Live", ""], false);
        let result = rule.edit(&stream).unwrap();
        stream["details"] = json!("Live");
        assert_eq!(result, stream);
        stream["details"] = json!("https://example.invalid/info");
        assert!(rule.edit(&stream).is_none());
    }

    #[test]
    fn oversized_or_missing_expansions_cancel_all_edits_for_that_activity() {
        let rule = rule("3", ["New", ":state::state:", ""], true);
        for state in [Value::Null, json!("a".repeat(65)), json!("Line\nbreak"), json!(42)] {
            let mut original = activity();
            original["state"] = state;
            assert!(rule.edit(&original).is_none());
        }
    }

    #[test]
    fn only_a_bounded_existing_presence_can_be_replaced() {
        let rule = Rules::new(vec![rule("keep", [&"a".repeat(128), "", ""], false)]).unwrap();
        let mut body = json!({"activities":[activity()]});
        let data = body.to_string();
        for op in [0, 1, 2, 4, 6, 8, 42] { assert!(rule.replacement(TAG, op, &data).is_none()); }
        assert!(rule.replacement(TAG + 1, 3, &data).is_none());
        for malformed in ["", "{", "null", "[]", "{}", r#"{"activities":{}}"#, r#"{"activities":[]}"#] {
            assert!(rule.replacement(TAG, 3, malformed).is_none());
        }
        body["padding"] = json!("a".repeat(MAX_BODY - data.len() - 50));
        assert!(body.to_string().len() < MAX_BODY);
        assert!(rule.replacement(TAG, 3, &body.to_string()).is_none());
        assert!(rule.replacement(TAG, 3, &" ".repeat(MAX_BODY + 1)).is_none());
    }

    #[test]
    fn running_lists_detected_applications_without_spotify_or_invalid_entries() {
        let frame = json!({ "status": "online", "activities": [
            { "name": "Demo", "application_id": APP, "type": 0, "flags": 3 },
            { "name": "Spotify", "application_id": OTHER, "type": 2, "flags": 48 },
            { "name": "Demo encore", "application_id": APP, "type": 0 },
            { "name": "Statut", "type": 4 },
            { "name": "Faux", "application_id": "0123", "type": 0 },
            { "name": "Lien https://exemple.test", "application_id": "111111111111111113", "type": 0 },
            { "name": "Autre", "application_id": "111111111111111114", "type": 3 }
        ] }).to_string();
        assert_eq!(running(TAG, 3, &frame).unwrap(), vec![
            (APP.to_owned(), "Demo".to_owned()),
            ("111111111111111114".to_owned(), "Autre".to_owned()),
        ]);
        assert_eq!(running(TAG, 3, r#"{"activities":[]}"#), Some(vec![]));
        assert_eq!(running(TAG, 4, &frame), None);
        assert_eq!(running(TAG + 1, 3, &frame), None);
        assert_eq!(running(TAG, 3, "{}"), None);
    }
}
