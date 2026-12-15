/* SPDX-License-Identifier: GPL-3.0-or-later */

use serde_json::Value;
use std::collections::BTreeSet;

const MAX_LABELS: usize = 5;
const MAX_ITEMS: usize = 10;
const MAX_STEM: usize = 120;
const MAX_FILENAME: usize = 200;
const SUPPRESS_EMBEDS: u64 = 4;
const MEDIA_SUFFIXES: &[&str] = &["gif", "gifv", "webp", "mp4", "png", "jpg", "jpeg", "avif"];

fn unsafe_character(ch: char) -> bool {
    ch.is_control() || matches!(ch, '/' | '\\' | '?' | '#' | '&' | '<' | '>' | '|'
        | '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
}

fn decode_filename(name: &str) -> Option<String> {
    if name.len() > MAX_FILENAME * 4 || name.encode_utf16().take(MAX_FILENAME + 1).count() > MAX_FILENAME {
        return None;
    }
    let mut unescaped = Vec::with_capacity(name.len());
    let mut bytes = name.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let high = char::from(bytes.next()?).to_digit(16)? as u8;
            let low = char::from(bytes.next()?).to_digit(16)? as u8;
            unescaped.push(high * 16 + low);
        } else {
            unescaped.push(byte);
        }
    }
    let name = String::from_utf8(unescaped).ok()?;
    (!name.is_empty() && !name.chars().any(unsafe_character)).then_some(name)
}

fn url_filename(url: &str) -> Option<String> {
    if url.len() > 2_048 || url.chars().any(|ch| ch.is_whitespace() || matches!(ch, '\\' | '<' | '>' | '|')) {
        return None;
    }
    let (scheme, address) = url.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https") { return None; }
    let (host, path) = address.split(['?', '#']).next()?.split_once('/')?;
    if !host.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        || !host.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.'))
    {
        return None;
    }
    decode_filename(path.rsplit('/').next()?)
}

fn suffix(name: &str) -> Option<&str> { name.rsplit_once('.').map(|(_, extension)| extension) }

fn gif_media(item: &Value, filename: Option<&str>) -> bool {
    match item.get("content_type") {
        None | Some(Value::Null) => filename.and_then(suffix).is_some_and(|ext| ext.eq_ignore_ascii_case("gif")),
        Some(Value::String(mime)) if mime.trim().is_empty() =>
            filename.and_then(suffix).is_some_and(|ext| ext.eq_ignore_ascii_case("gif")),
        Some(Value::String(mime)) => mime.split(';').next().is_some_and(|mime| mime.trim().eq_ignore_ascii_case("image/gif")),
        Some(_) => false,
    }
}

fn described(item: &Value) -> bool {
    match item.get("description") {
        None | Some(Value::Null) => false,
        Some(Value::String(text)) => !text.trim().is_empty() && !text.trim().eq_ignore_ascii_case("gif"),
        Some(_) => true,
    }
}

fn spoiler(name: &str) -> bool { name.get(..8).is_some_and(|prefix| prefix.eq_ignore_ascii_case("spoiler_")) }

fn marked(item: &Value, field: &str) -> bool {
    !matches!(item.get(field), None | Some(Value::Null | Value::Bool(false)))
}

fn word_character(ch: char) -> bool {
    ch.is_alphabetic() || matches!(ch,
        '\u{0300}'..='\u{036f}' | '\u{1ab0}'..='\u{1aff}' | '\u{1dc0}'..='\u{1dff}'
        | '\u{2600}'..='\u{27bf}' | '\u{1f000}'..='\u{1faff}' | '\u{fe0e}' | '\u{fe0f}'
    )
}

fn label(filename: &str) -> Option<String> {
    if spoiler(filename) { return None; }
    let stem = match filename.rsplit_once('.') {
        Some((stem, ext)) if MEDIA_SUFFIXES.iter().any(|value| ext.eq_ignore_ascii_case(value)) => stem,
        _ => filename,
    };
    if (stem.len() >= 16 && stem.bytes().all(|byte| byte.is_ascii_hexdigit()))
        || (stem.len() >= 20 && stem.bytes().all(|byte| byte.is_ascii_alphanumeric())
            && stem.bytes().any(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    let without_digits: String = stem.chars().filter(|ch| !ch.is_ascii_digit()).collect();
    let mut words: Vec<_> = without_digits.split(|ch| !word_character(ch) && !matches!(ch, '\'' | '’'))
        .map(|word| word.trim_matches(['\'', '’']))
        .filter(|word| !word.is_empty())
        .collect();
    while words.len() > 1 && words.last().is_some_and(|word| word.eq_ignore_ascii_case("gif")) { words.pop(); }
    let label = words.into_iter().take(20).collect::<Vec<_>>().join(" ");
    if label.is_empty() || ["gif", "giphy", "tenor", "image", "media", "video", "animation"]
        .iter().any(|generic| label.eq_ignore_ascii_case(generic))
    {
        return None;
    }
    let shortened = label.char_indices().nth(MAX_STEM - 1).filter(|_| label.chars().count() > MAX_STEM);
    Some(match shortened { Some((end, _)) => format!("{}…", &label[..end]), None => label })
}

fn attachment_label(item: &Value) -> Option<String> {
    if !item.is_object() || described(item) || marked(item, "is_spoiler") { return None; }
    if item.get("flags").is_some_and(|flags| !flags.is_null() && flags.as_u64().is_none_or(|value| value & 8 != 0)) { return None; }
    let name = item.get("filename").and_then(Value::as_str).and_then(decode_filename);
    let path_name = item.get("url").and_then(Value::as_str).and_then(url_filename);
    if name.iter().chain(&path_name).any(|name| spoiler(name)) { return None; }
    let candidate = name.or(path_name)?;
    gif_media(item, Some(&candidate)).then(|| label(&candidate)).flatten()
}

fn embed_label(embed: &Value) -> Option<String> {
    if !embed.is_object() || described(embed) || marked(embed, "is_spoiler") { return None; }
    let media: Vec<_> = ["image", "video", "thumbnail"].into_iter().filter_map(|field| embed.get(field)).collect();
    if media.iter().any(|item| described(item) || marked(item, "is_spoiler")) { return None; }
    let names: Vec<_> = media.iter().map(|item| item.get("url").and_then(Value::as_str).and_then(url_filename)).collect();
    let page = embed.get("url").and_then(Value::as_str).and_then(url_filename);
    if names.iter().flatten().chain(&page).any(|name| spoiler(name)) { return None; }
    let is_gif = embed.get("type").and_then(Value::as_str) == Some("gifv")
        || media.iter().zip(&names).any(|(item, name)| gif_media(item, name.as_deref()));
    if !is_gif { return None; }
    names.into_iter().flatten().chain(page).find_map(|name| label(&name))
}

pub fn caption(message: &Value) -> Option<String> {
    if !message.is_object() || ["hidden", "redacted", "deleted", "unavailable", "tombstone", "tombstoned"]
        .iter().any(|key| marked(message, key))
        || message.get("deleted_at").is_some_and(|value| !value.is_null())
        || message.get("content").is_some_and(|content| !content.is_null() && content.as_str().is_none_or(|text| text.contains("||")))
    {
        return None;
    }
    let flags = match message.get("flags") {
        None | Some(Value::Null) => 0,
        Some(flags) => flags.as_u64()?,
    };
    let arrays = |key| message.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let attachments = arrays("attachments").iter().take(MAX_ITEMS).filter_map(attachment_label);
    let embeds = (flags & SUPPRESS_EMBEDS == 0).then(|| arrays("embeds")).unwrap_or_default()
        .iter().take(MAX_ITEMS).filter_map(embed_label);
    let mut seen = BTreeSet::new();
    let labels: Vec<_> = attachments.chain(embeds).filter(|label| seen.insert(label.to_lowercase())).take(MAX_LABELS).collect();
    (!labels.is_empty()).then(|| format!("GIF · {}", labels.join(" · ")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn captions_match_descriptive_cached_gifs_in_order_without_parameters() {
        let row = json!({
            "attachments": [
                {"filename":"danse%20à%20deux.gif"},
                {"filename":"DANSE_À_DEUX.gif"},
                {"content_type":"image/gif; charset=binary","url":"https://cdn.example.com/cafe-dansant.gif?token=hidden"}
            ],
            "embeds":[{"type":"gifv","video":{"url":"https://cdn.example.com/giphy.mp4"},"url":"https://example.com/view/capybara-friend-gif-12345"}]
        });
        assert_eq!(caption(&row).as_deref(), Some("GIF · danse à deux · cafe dansant · capybara friend"));
    }

    #[test]
    fn suppresses_spoilers_authored_descriptions_hidden_messages_and_non_gif_media() {
        for row in [
            json!({"attachments":[{"filename":"chat.gif","description":"Une description lisible"}]}),
            json!({"attachments":[{"filename":"chat.gif","flags":8}]}),
            json!({"attachments":[{"filename":"chat.gif","is_spoiler":true}]}),
            json!({"attachments":[{"filename":"%53POILER_chat.gif"}]}),
            json!({"attachments":[{"filename":"chat.gif","content_type":"image/webp"}]}),
            json!({"attachments":[{"filename":"gif.gif"}]}),
            json!({"attachments":[{"filename":"sh252995a33bd24207cdfbfa3.gif"}]}),
            json!({"attachments":[{"filename":"bad%00.gif"}]}),
            json!({"attachments":[{"filename":"bad%E2%80%AE.gif"}]}),
            json!({"content":"||spoiler||","attachments":[{"filename":"chat.gif"}]}),
            json!({"hidden":true,"attachments":[{"filename":"chat.gif"}]}),
            json!({"flags":4,"embeds":[{"type":"gifv","video":{"url":"https://cdn.example.com/chat.mp4"}}]}),
            json!({"embeds":[{"type":"gifv","video":{"url":"https://cdn.example.com/chat.mp4","description":"Une description"}}]}),
            json!({"embeds":[{"type":"gifv","video":{"url":"https://cdn.example.com/%53POILER_chat.mp4"},"url":"https://example.com/view/chat"}]}),
        ] {
            assert_eq!(caption(&row), None, "{row}");
        }
    }

    #[test]
    fn bounds_result_count_and_retains_unicode_labels() {
        let names = ["un", "deux", "trois", "quatre", "cinq", "six"].map(|name| json!({"filename":format!("{name}.gif")}));
        assert_eq!(caption(&json!({"attachments":names})).as_deref(), Some("GIF · un · deux · trois · quatre · cinq"));
        let cats = "🐈".repeat(90);
        assert_eq!(caption(&json!({"attachments":[{"filename":format!("{cats}.gif")}]})), Some(format!("GIF · {cats}")));
    }
}
