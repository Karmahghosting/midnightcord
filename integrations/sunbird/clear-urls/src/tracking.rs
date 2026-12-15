/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::ops::Range;

use crate::code_spans;

const MAX_MESSAGE_LENGTH: usize = 32_000;

fn scheme(bytes: &[u8]) -> Option<usize> {
    [b"https://".as_slice(), b"http://"].into_iter()
        .find(|prefix| bytes.get(..prefix.len()).is_some_and(|start| start.eq_ignore_ascii_case(prefix)))
        .map(<[u8]>::len)
}

fn prose_end(token: &str) -> usize {
    let (parentheses, brackets) = token.bytes().fold((0isize, 0isize), |(parentheses, brackets), byte| {
        match byte {
            b'(' => (parentheses + 1, brackets),
            b')' => (parentheses - 1, brackets),
            b'[' => (parentheses, brackets + 1),
            b']' => (parentheses, brackets - 1),
            _ => (parentheses, brackets),
        }
    });
    let (mut parentheses, mut brackets) = (parentheses, brackets);
    let mut end = token.len();
    while end != 0 {
        match token.as_bytes()[end - 1] {
            b'.' | b',' | b'!' | b';' | b':' => {}
            b')' if parentheses < 0 => parentheses += 1,
            b']' if brackets < 0 => brackets += 1,
            _ => break,
        }
        end -= 1;
    }
    end
}

fn valid_authority(authority: &str) -> bool {
    let domain = match authority.rsplit_once(':') {
        Some((domain, port)) => {
            if port.is_empty() || port.len() > 5 || !port.bytes().all(|byte| byte.is_ascii_digit())
                || port.parse::<u16>().is_err()
            {
                return false;
            }
            domain
        }
        None => authority,
    };
    let domain = domain.strip_suffix('.').unwrap_or(domain);
    if !domain.contains('.') || domain.len() > 253 {
        return false;
    }
    if ["cdn.discordapp.com", "cdn.discordapp.net", "media.discordapp.com", "media.discordapp.net"]
        .into_iter().any(|protected| domain.eq_ignore_ascii_case(protected))
    {
        return false;
    }
    domain.split('.').all(|label| {
        !label.is_empty() && label.len() <= 63 && !label.starts_with('-') && !label.ends_with('-')
            && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    })
}

fn query_key(raw: &str) -> Option<String> {
    if !raw.contains(['%', '+']) {
        return (!raw.chars().any(char::is_control)).then(|| raw.to_ascii_lowercase());
    }
    let mut bytes = raw.bytes();
    let mut decoded = Vec::with_capacity(raw.len());
    while let Some(byte) = bytes.next() {
        match byte {
            b'%' => {
                let hi = char::from(bytes.next()?).to_digit(16)? as u8;
                let lo = char::from(bytes.next()?).to_digit(16)? as u8;
                decoded.push(hi << 4 | lo);
            }
            b'+' => decoded.push(b' '),
            _ => decoded.push(byte),
        }
    }
    let decoded = String::from_utf8(decoded).ok()?;
    (!decoded.chars().any(char::is_control)).then(|| decoded.to_ascii_lowercase())
}

fn is_tracking(key: &str) -> bool {
    matches!(
        key,
        "utm_source" | "utm_medium" | "utm_campaign" | "utm_term" | "utm_content"
        | "utm_id" | "utm_source_platform" | "utm_creative_format" | "utm_marketing_tactic"
        | "fbclid" | "gclid" | "dclid" | "gbraid" | "wbraid" | "msclkid" | "ttclid"
        | "twclid" | "yclid" | "igshid" | "mc_cid" | "mc_eid" | "_hsenc" | "_hsmi"
        | "mkt_tok" | "vero_id"
    )
}

fn is_protected(key: &str) -> bool {
    matches!(
        key,
        "auth" | "authorization" | "access_token" | "token" | "key" | "api_key" | "api-key"
        | "apikey" | "sig" | "signature" | "hm" | "policy" | "key-pair-id" | "expires"
    ) || key.starts_with("x-amz-") || key.starts_with("x-goog-")
}

fn clean_link(token: &str, scheme_length: usize) -> Option<String> {
    let end = prose_end(token);
    let url = &token[..end];
    let (address, fragment) = url.split_once('#').map_or((url, ""), |(left, _)| (left, &url[left.len()..]));
    let (prefix, query) = address.split_once('?')?;
    let authority = prefix.get(scheme_length..)?.split('/').next()?;
    if !valid_authority(authority)
        || url.chars().any(|ch| ch == '\\' || ch.is_control() || ch.is_whitespace())
        || url.match_indices('%').any(|(at, _)| {
            !url.as_bytes().get(at + 1..at + 3).is_some_and(|escape| escape.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return None;
    }

    let mut removed = false;
    let mut kept = Vec::new();
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let key = query_key(pair.split_once('=').map_or(pair, |(key, _)| key))?;
        if is_protected(&key) { return None; }
        if is_tracking(&key) {
            removed = true;
        } else {
            kept.push(pair);
        }
    }
    if !removed { return None; }

    let mut output = String::with_capacity(token.len());
    output.push_str(prefix);
    for (index, pair) in kept.into_iter().enumerate() {
        output.push(if index == 0 { '?' } else { '&' });
        output.push_str(pair);
    }
    output.push_str(fragment);
    output.push_str(&token[end..]);
    Some(output)
}

fn collect_changes(text: &str, offset: usize, changes: &mut Vec<(Range<usize>, String)>) {
    let mut at = 0;
    while at < text.len() {
        let Some(length) = scheme(&text.as_bytes()[at..]) else {
            at += 1;
            continue;
        };
        let tail = &text[at + length..];
        let tail_len = tail.find(|ch: char| ch.is_whitespace() || matches!(ch, '<' | '>' | '"' | '\'' | '\x60'))
            .unwrap_or(tail.len());
        let end = at + length + tail_len;
        if let Some(next) = clean_link(&text[at..end], length) {
            changes.push((offset + at..offset + end, next));
        }
        at = end;
    }
}

pub(crate) fn clean_message(text: &str) -> Option<String> {
    if !text.contains('?') || text.len() > MAX_MESSAGE_LENGTH * 3 || text.encode_utf16().count() > MAX_MESSAGE_LENGTH {
        return None;
    }
    let mut changes = Vec::new();
    let mut start = 0;
    for code in code_spans::spans(text) {
        collect_changes(&text[start..code.start], start, &mut changes);
        start = code.end;
    }
    collect_changes(&text[start..], start, &mut changes);
    if changes.is_empty() { return None; }

    let mut output = String::with_capacity(text.len());
    let mut start = 0;
    for (range, clean) in changes {
        output.push_str(&text[start..range.start]);
        output.push_str(&clean);
        start = range.end;
    }
    output.push_str(&text[start..]);
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::{MAX_MESSAGE_LENGTH, clean_message};

    #[test]
    fn removes_known_keys_and_preserves_surrounding_markup_and_remaining_bytes() {
        let original = "Voir [le lien](https://Example.com/path%2F?q=a%2Bb&%75tm_source=test&FBCLID=no#section).";
        assert_eq!(clean_message(original).as_deref(),
            Some("Voir [le lien](https://Example.com/path%2F?q=a%2Bb#section)."));
        assert_eq!(clean_message("<https://example.com/?utm_medium=email&utm_id=42>").as_deref(),
            Some("<https://example.com/>"));
        assert_eq!(clean_message("https://example.com/a_(b)?utm_source=x.").as_deref(),
            Some("https://example.com/a_(b)."));
        assert_eq!(clean_message("É https://example.com/猫?utm_source=x&q=招 ❤️ HTTP://foo.com?gclid=y").as_deref(),
            Some("É https://example.com/猫?q=招 ❤️ HTTP://foo.com"));
    }

    #[test]
    fn keeps_private_signed_and_unrecognized_links_intact() {
        for input in [
            "https://example.com/file?utm_source=demo&X-Amz-Signature=synthetic",
            "https://example.com/file?utm_source=demo&%78-goog-signature=synthetic",
            "https://EXAMPLE.com/post?utm_source=demo&token=example",
            "https://cdn.discordapp.com./attachments/123/456/a.png?utm_source=demo",
            "https://example.com/post?utm_source=x&token%00=example",
            "https://user:example@example.com/page?utm_source=demo",
            "https://example.com/page?utm_source=demo&invalid%XY=true",
            "https://example.com/page?utm_source=demo&%FF=true",
            "https://example.com/page%bad%?utm_source=demo",
            "https://example.com/page?utm_source=demo&keep=invalid%XY",
            "https://example.com/page?ref=source&keep=1",
            "https://example.com/page#bookmark?utm_source=demo",
            "https://example.com:99999/?utm_source=demo",
            "https://example..com/?utm_source=demo",
        ] {
            assert_eq!(clean_message(input), None, "{input}");
        }
    }

    #[test]
    fn leaves_code_and_unfinished_fences_intact_and_rewrites_adjacent_prose() {
        let link = "https://example.com/?utm_source=demo";
        let clean = "https://example.com/";
        let input = format!("[voir]({link}) \x60{link}\x60\n\x60\x60\x60rust\n{link}\n\x60\x60\x60\n{link} aussi\n\x60\x60\x60\n{link}");
        let expected = format!("[voir]({clean}) \x60{link}\x60\n\x60\x60\x60rust\n{link}\n\x60\x60\x60\n{clean} aussi\n\x60\x60\x60\n{link}");
        assert_eq!(clean_message(&input).as_deref(), Some(expected.as_str()));
        let nested = format!("\x60\x60\x60\x60\n{link}\n\x60\x60\x60\n{link}\n  \x60\x60\x60\x60\r\n{link}");
        assert_eq!(clean_message(&nested).as_deref(),
            Some(format!("\x60\x60\x60\x60\n{link}\n\x60\x60\x60\n{link}\n  \x60\x60\x60\x60\r\n{clean}").as_str()));
        assert_eq!(clean_message(&format!("\\\x60 {link}")).as_deref(), Some(format!("\\\x60 {clean}").as_str()));
        assert!(clean_message(&format!("{link}{}", " ".repeat(MAX_MESSAGE_LENGTH))).is_none());
    }
}
