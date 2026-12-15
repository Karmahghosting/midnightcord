/* Midnightcord port of ReverseImageSearch by Vendicated and Nuckyz. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::fmt::Write;

pub(crate) const ENGINES: [(&str, &str); 7] = [
    ("Google Lens", "https://lens.google.com/uploadbyurl?url="),
    ("Yandex", "https://yandex.com/images/search?rpt=imageview&url="),
    ("SauceNAO", "https://saucenao.com/search.php?url="),
    ("IQDB", "https://iqdb.org/?url="),
    ("Bing", "https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:"),
    ("TinEye", "https://www.tineye.com/search?url="),
    ("ImgOps", "https://imgops.com/start?url="),
];

const EXCLUDED_DOMAINS: [&str; 15] = [
    "discord.com", "discordapp.com", "discordapp.net", "discordcdn.com", "discord.gg", "discord.media",
    "local", "localhost", "localdomain", "internal", "lan", "home.arpa", "test", "invalid", "onion",
];

pub(crate) fn external_address(content: &str) -> Option<&str> {
    if content.len() > 2048 {
        return None;
    }
    let address = content.trim();
    let (scheme, address_body) = address.split_once("://")?;
    let (host, path) = address_body.split_once('/')?;
    if !scheme.eq_ignore_ascii_case("https") || !valid_host(host) || !valid_path(path) {
        return None;
    }
    Some(address)
}

fn valid_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let Some((_, top_level)) = host.rsplit_once('.') else { return false; };
    host.len() <= 253
        && top_level.starts_with(|c: char| c.is_ascii_lowercase())
        && host.split('.').all(|label| {
            label.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && label.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric)
                && label.len() <= 63
                && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        && !EXCLUDED_DOMAINS.iter().any(|suffix| {
            host == *suffix || host.strip_suffix(suffix).is_some_and(|prefix| prefix.ends_with('.'))
        })
}

fn valid_path(path: &str) -> bool {
    if path.bytes().any(|byte| {
        !byte.is_ascii_graphic()
            || matches!(byte, b'?' | b'#' | b'\\' | b'<' | b'>' | b'|' | b'"' | b'`' | b'{' | b'}')
    }) {
        return false;
    }
    path.split('%').skip(1).all(|escape| {
        let Some(hex) = escape.get(..2).filter(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
        else {
            return false;
        };
        u8::from_str_radix(hex, 16).is_ok_and(|byte| {
            !byte.is_ascii_control() && !matches!(byte, b'?' | b'#' | b'%' | b'\\')
        })
    })
}

pub(crate) fn destination(engine: u32, address: &str) -> Option<String> {
    let (_, base) = ENGINES.get(engine as usize)?;
    let address = external_address(address)?;
    let mut result = String::from(*base);
    for byte in address.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            result.push(char::from(byte));
        } else {
            write!(result, "%{byte:02X}").ok()?;
        }
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::{destination, external_address};

    #[test]
    fn accepts_a_single_clean_external_address_without_requiring_a_file_extension() {
        for url in [
            "https://images.example.com/cat%20closeup.jpg",
            "HTTPS://example.COM/picture",
            "https://cdn.example.com/%C3%A9t%C3%A9.webp",
            "https://cdn.example.com/",
        ] {
            assert_eq!(external_address(&format!("  {url}\n")), Some(url));
        }
    }

    #[test]
    fn rejects_credentials_signed_urls_opaque_discord_links_and_local_hosts() {
        for url in [
            "https://cdn.example.com/photo.jpg?token=abc",
            "https://cdn.example.com/photo.jpg#secret",
            "https://cdn.example.com/photo.jpg%3Ftoken=abc",
            "https://cdn.example.com/%253fabc",
            "https://person@cdn.example.com/cat.jpg",
            "https://images.cdn.discordapp.com/attachments/123/456/photo.jpg",
            "https://media.discordapp.net/external/opaque/photo.jpg",
            "https://cdn.discord.com/photo.jpg",
            "https://cdn.example.internal/photo.jpg",
            "https://images.home.arpa/photo.jpg",
            "https://[::1]/photo.jpg",
            "https://192.168.10.2/photo.jpg",
            "https://localhost/photo.jpg",
            "https://cdn.example.com:8443/photo.jpg",
            "https://cdn..example.com/photo.jpg",
            "https://-cdn.example.com/photo.jpg",
        ] {
            assert_eq!(external_address(url), None, "{url}");
        }
    }

    #[test]
    fn rejects_ambiguous_message_content_or_malformed_paths() {
        for content in [
            "https://cdn.example.com",
            "http://cdn.example.com/photo.jpg",
            "<https://cdn.example.com/photo.jpg>",
            "extra https://cdn.example.com/photo.jpg",
            "https://cdn.example.com/one.jpg\nhttps://cdn.example.com/two.jpg",
            "https://cdn.example.com/bad%0a.jpg",
            "https://cdn.example.com/bad%.jpg",
            "https://cdn.example.com/bad%+a.jpg",
            "https://cdn.example.com/one.png\\two.jpg",
        ] {
            assert_eq!(external_address(content), None, "{content}");
        }
        assert_eq!(external_address(&format!("https://example.com/{}", "a".repeat(2048))), None);
    }

    #[test]
    fn only_a_known_engine_receives_the_encoded_image_address() {
        let address = "https://pictures.example.com/cat%20closeup.jpg";
        assert_eq!(
            destination(5, address).as_deref(),
            Some("https://www.tineye.com/search?url=https%3A%2F%2Fpictures.example.com%2Fcat%2520closeup.jpg")
        );
        assert_eq!(destination(7, address), None);
        assert_eq!(destination(u32::MAX, address), None);
        assert_eq!(destination(0, "https://example.com/cat.jpg?token=abc"), None);
    }
}
