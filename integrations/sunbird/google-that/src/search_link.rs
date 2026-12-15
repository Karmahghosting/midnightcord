/* Midnightcord port of GoogleThat by Samwich and KrystalSkull. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{fmt::Write, net::Ipv6Addr};

const MAX_QUERY: usize = 256;
const MAX_PREVIEW: usize = 2_000;
pub(crate) const MAX_CUSTOM: usize = 512;

pub(crate) const ENGINES: [(&str, &str); 10] = [
    ("Google", "https://www.google.com/search?q="),
    ("Bing", "https://www.bing.com/search?q="),
    ("Yahoo", "https://search.yahoo.com/search?p="),
    ("DuckDuckGo", "https://duckduckgo.com/?q="),
    ("Baidu", "https://www.baidu.com/s?wd="),
    ("Yandex", "https://yandex.com/search/?text="),
    ("Ecosia", "https://www.ecosia.org/search?q="),
    ("Ask", "https://www.ask.com/web?q="),
    ("AOL", "https://search.aol.com/aol/search?q="),
    ("LetMeGoogleThatForYou", "https://letmegooglethat.com/?q="),
];

pub(crate) const FORMATS: [(&str, &str); 4] = [
    ("url", "Lien direct"),
    ("no-embed", "Lien direct sans aperçu"),
    ("hyperlink", "Lien avec le texte de recherche"),
    ("hyperlink-no-embed", "Lien avec le texte de recherche, sans aperçu"),
];

#[derive(PartialEq, Eq, Debug)]
pub(crate) enum LinkError {
    Empty,
    Query,
    Engine,
    Length,
}

impl LinkError {
    pub(crate) fn message(&self) -> &'static str {
        match self {
            Self::Empty => "Entre ton texte pour préparer un lien.",
            Self::Query => "Entre un texte sur une seule ligne, avec 256 caractères au maximum.",
            Self::Engine => "Vérifie l’adresse du moteur personnalisé dans les réglages GoogleThat.",
            Self::Length => "Le lien de recherche est trop long.",
        }
    }
}

fn valid_port(port: &str) -> bool {
    port.len() <= 5 && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|value| value != 0)
}

fn valid_authority(authority: &str) -> bool {
    if let Some(after_bracket) = authority.strip_prefix('[') {
        return after_bracket.split_once(']').is_some_and(|(address, suffix)| {
            address.parse::<Ipv6Addr>().is_ok()
                && (suffix.is_empty() || suffix.strip_prefix(':').is_some_and(valid_port))
        });
    }

    let (host, port) = authority.split_once(':').map_or((authority, None), |(host, port)| (host, Some(port)));
    port.is_none_or(valid_port)
        && host.len() <= 253
        && host.split('.').all(|label| {
            label.len() <= 63
                && label.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && label.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric)
                && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

fn valid_custom_base(base: &str) -> bool {
    if base.len() > MAX_CUSTOM {
        return false;
    }
    let Some((scheme, remainder)) = base.split_once("://") else { return false; };
    let Some(path_start) = remainder.find(['/', '?']) else { return false; };
    let (authority, path) = remainder.split_at(path_start);
    (scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        && valid_authority(authority)
        && path.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'%' | b'.' | b'_' | b'~' | b'!' | b'$' | b'&' | b'\'' | b'*'
                    | b'+' | b',' | b';' | b'=' | b':' | b'@' | b'/' | b'?' | b'-')
        })
        && path.split('%').skip(1).all(|escape| {
            escape.get(..2).is_some_and(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
        })
}

pub(crate) fn prepare(raw: &str, engine: &str, format: &str, custom_base: &str) -> Result<String, LinkError> {
    if raw.encode_utf16().take(MAX_QUERY + 1).count() > MAX_QUERY
        || raw.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(LinkError::Query);
    }
    let query = raw.trim();
    if query.is_empty() {
        return Err(LinkError::Empty);
    }
    let base = if custom_base.is_empty() {
        ENGINES.iter().find(|(key, _)| *key == engine).unwrap_or(&ENGINES[0]).1
    } else if valid_custom_base(custom_base) {
        custom_base
    } else {
        return Err(LinkError::Engine);
    };

    let mut url = String::from(base);
    for byte in query.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            url.push(char::from(byte));
        } else {
            write!(url, "%{byte:02X}").map_err(|_| LinkError::Query)?;
        }
    }

    let result = match format {
        "no-embed" => format!("<{url}>"),
        "hyperlink" | "hyperlink-no-embed" => {
            let mut label = String::with_capacity(query.len());
            for c in query.chars() {
                if matches!(c, '\\' | '`' | '*' | '_' | '~' | '|' | '[' | ']' | '<' | '>') {
                    label.push('\\');
                }
                label.push(c);
            }
            if format == "hyperlink" { format!("[{label}]({url})") }
            else { format!("[{label}](<{url}>)") }
        }
        _ => url,
    };
    (result.len() <= MAX_PREVIEW).then_some(result).ok_or(LinkError::Length)
}

#[cfg(test)]
mod tests {
    use super::{ENGINES, FORMATS, LinkError, prepare};

    #[test]
    fn all_classic_engines_keep_their_search_prefix_and_encode_text() {
        for (engine, base) in ENGINES {
            assert_eq!(prepare("  chat & chien 🐱 ", engine, "", "").unwrap(),
                format!("{base}chat%20%26%20chien%20%F0%9F%90%B1"));
        }
        assert_eq!(prepare("test", "absent", "", "").unwrap(), format!("{}test", ENGINES[0].1));
    }

    #[test]
    fn formats_control_markdown_preview_and_escape_the_label() {
        let custom = "https://search.example.com/?q=";
        let url = "https://search.example.com/?q=%5Bchat%5D%20%26%20%2Alapin%2A";
        let expected = [
            url.to_owned(),
            format!("<{url}>"),
            format!("[\\[chat\\] & \\*lapin\\*]({url})"),
            format!("[\\[chat\\] & \\*lapin\\*](<{url}>)"),
        ];
        for ((key, _), value) in FORMATS.into_iter().zip(expected) {
            assert_eq!(prepare("[chat] & *lapin*", "Bing", key, custom).unwrap(), value);
        }
    }

    #[test]
    fn custom_search_prefix_can_include_a_port_or_ip_literal() {
        for base in [
            "https://moteur.example/recherche?q=",
            "https://engine.example.com/?lang=fr%2DFR&q=",
            "https://search.example.com/?q=",
            "http://localhost:3000/search?q=",
            "http://[::1]:8080/?q=",
        ] {
            assert_eq!(prepare("une recherche", "Google", "", base).unwrap(), format!("{base}une%20recherche"));
        }
    }

    #[test]
    fn custom_search_prefix_rejects_malformed_authority_and_markdown_delimiters() {
        for base in [
            "javascript:alert(1)", "https://host@search.example/q=",
            "https://search.example:0/?q=", "https://search.example:65536/q=",
            "https://search.example/?q=#fragment", "https://search.example/q=%xy",
            "https://search.example/q=)[](", "https://search.example",
            "https://search.example/q=\n", "https://[:::1]:80/q=",
            "https://search..example/?q=", "https://search .example/?q=",
        ] {
            assert_eq!(prepare("test", "Google", "", base), Err(LinkError::Engine), "{base}");
        }
    }

    #[test]
    fn rejects_empty_multiline_overlong_or_unsafe_queries() {
        assert_eq!(prepare("   ", "Google", "", ""), Err(LinkError::Empty));
        assert_eq!(prepare("chat\nchien", "Google", "", ""), Err(LinkError::Query));
        assert_eq!(prepare("chat\u{202e}chien", "Google", "", ""), Err(LinkError::Query));
        assert_eq!(prepare(&"a".repeat(257), "Google", "", ""), Err(LinkError::Query));
        assert_eq!(prepare(&"🐱".repeat(129), "Google", "", ""), Err(LinkError::Query));
        assert_eq!(prepare(&"🦀".repeat(128), "Google", "hyperlink", ""), Err(LinkError::Length));
        assert_eq!(LinkError::Empty.message(), "Entre ton texte pour préparer un lien.");
    }
}
