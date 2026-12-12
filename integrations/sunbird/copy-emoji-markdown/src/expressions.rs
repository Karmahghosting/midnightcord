/* SPDX-License-Identifier: GPL-3.0-or-later */

use unicode_properties::emoji::{EmojiStatus, UnicodeEmoji, is_regional_indicator};
use unicode_segmentation::UnicodeSegmentation;

const MAX_CUSTOM_UTF16: usize = 32_000;
const MAX_UNICODE_UTF16: usize = 8_000;
const MAX_EMOJI: usize = 64;
const MAX_CUSTOM_BYTES: usize = 66;
const MAX_UNICODE_BYTES: usize = 128;

#[derive(Clone, Copy)]
pub(crate) enum Format {
    Custom,
    Unicode,
}

fn whitespace(character: char) -> bool {
    character.is_whitespace() || character == '\u{feff}'
}

fn url_start(ascii: &[u8], after_run: &str) -> Option<usize> {
    let www = ascii.windows(4).position(|prefix| prefix.eq_ignore_ascii_case(b"www."));
    let scheme = after_run.starts_with("://")
        .then(|| ascii.iter().position(u8::is_ascii_alphabetic))
        .flatten();
    www.into_iter().chain(scheme).min()
}

fn visible_prose(text: &str, mut visit: impl FnMut(&str) -> bool) {
    // Let Discord render ambiguous link destinations; they may contain nested syntax.
    if text.match_indices(']').any(|(index, _)| text[index + 1..].trim_start_matches(whitespace).starts_with('(')) {
        return;
    }
    let (mut cursor, mut visible_start, mut fence) = (0, 0, 0);
    let mut spoiler = false;
    while let Some(head) = text[cursor..].chars().next() {
        let tail = &text[cursor..];
        let (start, width) = if head == '\\' {
            let width = tail[1..].chars().next().map_or(1, |next| 1 + next.len_utf8());
            (cursor, width)
        } else if head == '`' {
            (cursor, tail.bytes().take_while(|byte| *byte == b'`').count())
        } else if tail.starts_with("||") {
            (cursor, 2)
        } else if head.is_ascii_alphanumeric() || matches!(head, '+' | '-' | '.') {
            let length = tail.bytes().take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.')).count();
            let Some(url) = url_start(&tail.as_bytes()[..length], &tail[length..]) else {
                cursor += length;
                continue;
            };
            let width = tail[url..].find(whitespace).unwrap_or(tail.len() - url);
            (cursor + url, width)
        } else {
            cursor += head.len_utf8();
            continue;
        };
        if !spoiler && fence == 0 && visible_start < start && !visit(&text[visible_start..start]) {
            return;
        }
        if head == '`' {
            if fence == 0 { fence = width; }
            else if fence == width { fence = 0; }
        } else if head == '|' && fence == 0 {
            spoiler = !spoiler;
        }
        cursor = start + width;
        visible_start = cursor;
    }
    if !spoiler && fence == 0 && visible_start < text.len() {
        visit(&text[visible_start..]);
    }
}

fn custom_emoji(body: &str) -> Option<String> {
    let (animated, body) = if let Some(fields) = body.strip_prefix("a:") {
        ("a", fields)
    } else {
        ("", body.strip_prefix(':')?)
    };
    let (label, id) = body.split_once(':')?;
    let name = match label.split_once('~') {
        Some((name, suffix)) if (1..=8).contains(&suffix.len()) && suffix.bytes().all(|byte| byte.is_ascii_digit()) => name,
        Some(_) => return None,
        None => label,
    };
    if !(2..=32).contains(&name.len()) || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        || !(17..=20).contains(&id.len()) || id.starts_with('0') || !id.bytes().all(|byte| byte.is_ascii_digit())
        || id.parse::<u64>().is_err()
    {
        return None;
    }
    Some(format!("<{animated}:{name}:{id}>"))
}

fn emoji_element(part: &str, joined: bool) -> bool {
    let mut characters = part.chars().peekable();
    let Some(base) = characters.next() else { return false };
    if joined && matches!(base, '\u{1f9b0}'..='\u{1f9b3}') {
        return characters.next().is_none();
    }
    let status = base.emoji_status();
    let variation = characters.next_if_eq(&'\u{fe0f}').is_some();
    match (status, characters.next()) {
        (EmojiStatus::EmojiModifierBase | EmojiStatus::EmojiPresentationAndModifierBase, Some('\u{1f3fb}'..='\u{1f3ff}')) => {
            characters.next().is_none()
        }
        (EmojiStatus::EmojiPresentation | EmojiStatus::EmojiPresentationAndModifierBase, None) => true,
        (EmojiStatus::EmojiOther | EmojiStatus::EmojiModifierBase, None) => variation,
        _ => false,
    }
}

fn unicode_emoji(value: &str) -> bool {
    if value.len() > MAX_UNICODE_BYTES {
        return false;
    }
    let mut characters = value.chars();
    let Some(first) = characters.next() else { return false };
    if first.is_ascii() {
        return (first.is_ascii_digit() || matches!(first, '#' | '*'))
            && matches!(characters.as_str(), "\u{20e3}" | "\u{fe0f}\u{20e3}");
    }
    if is_regional_indicator(first) {
        return characters.next().is_some_and(is_regional_indicator) && characters.next().is_none();
    }
    if first == '🏴' && characters.as_str().ends_with('\u{e007f}') {
        // The three Unicode subdivision flags.
        return matches!(characters.as_str(),
            "\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"
                | "\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}"
                | "\u{e0067}\u{e0062}\u{e0077}\u{e006c}\u{e0073}\u{e007f}"
        );
    }
    value.split('\u{200d}').enumerate().all(|(index, part)| index < 9 && emoji_element(part, index != 0))
}

pub(crate) fn clipboard_text(content: &str, format: Format) -> Option<String> {
    let limit = match format {
        Format::Custom => MAX_CUSTOM_UTF16,
        Format::Unicode => MAX_UNICODE_UTF16,
    };
    if content.len() > limit * 3 || content.encode_utf16().count() > limit {
        return None;
    }
    let mut output = Vec::new();
    visible_prose(content, |segment| {
        match format {
            Format::Custom => {
                for (offset, _) in segment.match_indices('<') {
                    let body = &segment[offset + 1..];
                    if let Some(end) = body.bytes().take(MAX_CUSTOM_BYTES - 1).position(|byte| byte == b'>')
                        && let Some(emoji) = custom_emoji(&body[..end])
                    {
                        output.push(emoji);
                        if output.len() == MAX_EMOJI { return false; }
                    }
                }
            }
            Format::Unicode => {
                for (offset, cluster) in segment.grapheme_indices(true) {
                    if !segment[..offset].ends_with('\u{200d}') && unicode_emoji(cluster) {
                        output.push(cluster.to_owned());
                        if output.len() == MAX_EMOJI { return false; }
                    }
                }
            }
        }
        true
    });
    (!output.is_empty()).then(|| output.join(" "))
}

#[cfg(test)]
mod tests {
    use super::{Format, MAX_CUSTOM_UTF16, MAX_EMOJI, MAX_UNICODE_UTF16, clipboard_text};

    const STATIC: &str = "<:Duck_2:456789012345678901>";
    const ANIMATED: &str = "<a:wiggle:5678901234567890123>";
    const HIDDEN: &str = "<:hidden:678901234567890123>";

    #[test]
    fn custom_codes_preserve_format_and_order_without_surrounding_text() {
        let text = format!("Bonjour {STATIC} 🥳 <a:wiggle~12:5678901234567890123> ✨ {STATIC}");
        assert_eq!(clipboard_text(&text, Format::Custom), Some(format!("{STATIC} {ANIMATED} {STATIC}")));
        assert_eq!(clipboard_text(&text, Format::Unicode).as_deref(), Some("🥳 ✨"));
        let largest = format!("<a:{}~12345678:18446744073709551615>", "n".repeat(32));
        assert_eq!(clipboard_text(&largest, Format::Custom), Some(largest.replace("~12345678", "")));
        let malformed = "<:name:18446744073709551616> <:a:456789012345678901> <:bad-name:456789012345678901> <:bad:012345678901234567> <:bad:12345> <:bad~123456789:456789012345678901> <:bad:456789012345678901\n>";
        assert!(clipboard_text(malformed, Format::Custom).is_none());
    }

    #[test]
    fn visible_neighbors_survive_code_spoilers_escapes_and_opaque_links() {
        let text = format!(
            "{STATIC} 😀 `{HIDDEN} 😶` ||{HIDDEN} 🤫 `|| {HIDDEN}`|| \\{HIDDEN} \\👩‍🚒 https://example.invalid/{HIDDEN}🤭 ABCwww.example.invalid/🙊 {ANIMATED} 🌈"
        );
        assert_eq!(clipboard_text(&text, Format::Custom), Some(format!("{STATIC} {ANIMATED}")));
        assert_eq!(clipboard_text(&text, Format::Unicode).as_deref(), Some("😀 🌈"));
        for text in ["||🙈", "`😶`", "```text\n👻\n```", ":wave:", "www.example.invalid/🙊", "[lien] \t (https://example.invalid/🙉) 😀"] {
            assert!(clipboard_text(text, Format::Unicode).is_none(), "{text}");
        }
        for token in [format!("[link]({STATIC}) {STATIC}"), format!("{HIDDEN} ||{STATIC}") ] {
            let result = clipboard_text(&token, Format::Custom);
            assert!(!result.as_deref().is_some_and(|text| text.contains(STATIC)));
        }
    }

    #[test]
    fn unicode_clusters_keep_joiners_modifiers_flags_and_presentation() {
        let scotland = "🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}";
        let emoji = ["👩🏽‍💻", "🏳️‍🌈", "🇫🇷", "1️⃣", "*⃣", "🫠", "❤️", scotland, "🇨🇦", "👩🏽‍💻", "©️", "🧑‍🦰"];
        let text = format!("{} © ☀ 👋\u{fe0e} 🇫 🏽 ☀\u{fe0e} 3* 😀\u{fe0f}\u{fe0f}", emoji.join(" + "));
        assert_eq!(clipboard_text(&text, Format::Unicode), Some(emoji.join(" ")));
        assert!(clipboard_text("👩‍👩‍👩‍👩‍👩‍👩‍👩‍👩‍👩‍👩", Format::Unicode).is_none());
    }

    #[test]
    fn applies_utf16_and_result_bounds_independent_of_utf8_width() {
        let text = format!("{}{STATIC}", "a".repeat(MAX_CUSTOM_UTF16 - STATIC.len()));
        assert_eq!(clipboard_text(&text, Format::Custom).as_deref(), Some(STATIC));
        assert!(clipboard_text(&(text + "a"), Format::Custom).is_none());
        let text = "😀".repeat(MAX_UNICODE_UTF16 / 2);
        assert_eq!(clipboard_text(&text, Format::Unicode).unwrap().split(' ').count(), MAX_EMOJI);
        assert!(clipboard_text(&(text + "a"), Format::Unicode).is_none());
        assert_eq!(clipboard_text(&STATIC.repeat(MAX_EMOJI + 1), Format::Custom).unwrap().split(' ').count(), MAX_EMOJI);
    }
}
