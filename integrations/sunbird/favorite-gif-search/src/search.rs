/*
 * Midnightcord port of FavoriteGifSearch by Aria.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::collections::HashSet;

const MAX_ROWS: usize = 5_000;
const MAX_URL: usize = 2_048;
const MAX_EXPORT_BYTES: usize = 8 * 1024 * 1024;
const MAX_DIMENSION: u32 = 16_384;
const MAX_PREVIEW_PIXELS: u32 = 8_000_000;
const MAX_QUERY: usize = 120;
const PRIVATE_SUFFIXES: &[&str] = &[
    "localhost", "local", "localdomain", "internal", "test", "invalid", "example", "onion", "lan", "home.arpa",
];
const PREVIEW_HOSTS: &[&str] = &[
    "media.tenor.com", "c.tenor.com", "giphy.com", "cdn.discordapp.com", "media.discordapp.net",
    "i.imgur.com", "gif.fxtwitter.com",
];
const ATTACHMENT_KEYS: &[&str] = &["ex", "is", "hm", "signature", "token"];
const IMAGE_EXTENSIONS: &[&str] = &["gif", "webp", "avif", "png", "jpg", "jpeg"];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    Url,
    Path,
    #[default]
    HostAndPath,
}

impl Mode {
    pub fn from_setting(value: &str) -> Self {
        match value {
            "url" => Self::Url,
            "path" => Self::Path,
            _ => Self::HostAndPath,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Url => "URL entière",
            Self::Path => "Chemin",
            Self::HostAndPath => "Hôte et chemin",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scope {
    account: u64,
    channel: Option<u64>,
    guild: Option<u64>,
}

impl Scope {
    pub fn new(account: Option<u64>, channel: Option<u64>, guild: Option<u64>) -> Option<Self> {
        let account = account.filter(|&account| account != 0)?;
        if channel == Some(0) || guild == Some(0) { return None; }
        Some(Self { account, channel, guild })
    }

    pub fn can_insert(self) -> bool { self.channel.is_some() }

    pub fn allows_insert(self, event: Option<Self>, foreground: Option<Self>) -> bool {
        self.can_insert() && event == Some(self) && foreground == Some(self)
    }

    #[cfg(target_arch = "wasm32")]
    pub fn account(self) -> u64 { self.account }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PublicLink {
    url: String,
    host: String,
    encoded_path: String,
    path: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Gif {
    link: PublicLink,
    preview: Option<PublicLink>,
    width: u32,
    height: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Image<'a> {
    pub url: &'a str,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum LibraryError { TooMany, NoPublicLinks }

#[derive(Debug, PartialEq, Eq)]
pub enum ExportError { Empty, TooMany, TooLarge, NoPublicLinks }

#[derive(Debug, PartialEq, Eq)]
pub struct FavoritesExport {
    pub text: String,
    pub count: usize,
    pub skipped: usize,
}

pub fn unsafe_text(character: char) -> bool {
    character.is_control() || matches!(character, '\u{061c}' | '\u{200e}' | '\u{200f}'
        | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

pub fn query(input: &str) -> Option<String> {
    if input.encode_utf16().take(MAX_QUERY + 1).count() > MAX_QUERY || input.chars().any(unsafe_text) {
        return None;
    }
    Some(input.trim().to_lowercase())
}

fn decode(value: &str) -> Option<String> {
    let mut bytes = value.bytes();
    let mut decoded = Vec::with_capacity(value.len());
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let first = char::from(bytes.next()?).to_digit(16)?;
            let second = char::from(bytes.next()?).to_digit(16)?;
            decoded.push(((first << 4) + second) as u8);
        } else {
            decoded.push(byte);
        }
    }
    String::from_utf8(decoded).ok()
}

fn domain_or_subdomain(host: &str, domain: &str) -> bool {
    host == domain || host.strip_suffix(domain).is_some_and(|prefix| prefix.ends_with('.'))
}

fn dns_label(label: &str) -> bool {
    !label.is_empty() && label.len() <= 63
        && !label.starts_with('-') && !label.ends_with('-')
        && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn discord_asset(host: &str) -> bool {
    let Some((kind, domain)) = host.split_once('.') else { return false; };
    matches!(domain, "discordapp.com" | "discordapp.net" | "discord.com" | "discord.net")
        && (matches!(kind, "cdn" | "media")
            || kind.strip_prefix("images-ext-").is_some_and(|number| {
                !number.is_empty() && number.bytes().all(|digit| digit.is_ascii_digit())
            }))
}

fn signed_attachment(host: &str, path: &str, query: &str) -> bool {
    if !discord_asset(host) { return false; }
    let path = path.to_ascii_lowercase();
    let contains_segment = |name| path.split('/').any(|segment| segment.split('?').next() == Some(name));
    if contains_segment("ephemeral-attachments") { return true; }
    if !contains_segment("attachments") { return false; }
    let embedded_query = if host.starts_with("images-ext-") {
        path.split_once('?').map_or("", |(_, query)| query)
    } else { "" };
    [query, embedded_query].iter().any(|parameters| parameters.split(['&', ';']).any(|parameter| {
        let key = parameter.split('=').next().unwrap_or_default();
        decode(key).is_none_or(|key| ATTACHMENT_KEYS.contains(&key.to_ascii_lowercase().as_str()))
    }))
}

fn media_token(text: &str, max: usize) -> bool {
    (1..=max).contains(&text.len())
        && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn media_format(extension: &str) -> Option<u8> {
    match extension.to_ascii_lowercase().as_str() {
        "mp4" | "webm" => Some(2),
        image if IMAGE_EXTENSIONS.contains(&image) => Some(1),
        _ => None,
    }
}

impl PublicLink {
    fn parse(value: &str) -> Option<Self> {
        if value.len() > MAX_URL { return None; }
        let value = value.split('#').next()?;
        if !value.bytes().all(|byte| byte.is_ascii_graphic() && !matches!(byte, b'\\' | b'<' | b'>' | b'"' | b'`')) {
            return None;
        }
        let (scheme, address) = value.split_once("://")?;
        if !scheme.eq_ignore_ascii_case("https") { return None; }
        let host_len = address.find(['/', '?']).unwrap_or(address.len());
        let host = address[..host_len].to_ascii_lowercase();
        let host = host.strip_suffix('.').unwrap_or(&host);
        let (_, tld) = host.rsplit_once('.')?;
        if host.len() > 253 || !tld.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            || !host.split('.').all(dns_label) || PRIVATE_SUFFIXES.iter().any(|suffix| domain_or_subdomain(host, suffix))
        { return None; }

        let tail = &address[host_len..];
        let (encoded_path, raw_query) = tail.split_once('?').map_or((tail, None), |(path, query)| (path, Some(query)));
        let encoded_path = if encoded_path.is_empty() { "/" } else { encoded_path };
        let path = decode(encoded_path)?;
        let quoted_query = raw_query.unwrap_or_default();
        if path.chars().chain(decode(quoted_query)?.chars()).any(|character| unsafe_text(character) || character == '\\')
            || path.split('/').any(|segment| matches!(segment, "." | ".."))
            || signed_attachment(host, &path, quoted_query)
        { return None; }
        let mut url = format!("https://{host}{encoded_path}");
        if let Some(raw_query) = raw_query {
            url.push('?');
            url.push_str(raw_query);
        }
        (url.len() <= MAX_URL).then_some(Self { url, host: host.to_owned(), encoded_path: encoded_path.to_owned(), path })
    }

    fn media_host(&self) -> bool {
        PREVIEW_HOSTS.contains(&self.host.as_str()) || domain_or_subdomain(&self.host, "giphy.com")
    }

    fn image(&self) -> bool {
        self.path.rsplit_once('.').is_some_and(|(_, extension)| media_format(extension) == Some(1))
    }

    fn collection_media(&self) -> Option<(Self, u8)> {
        if self.path != self.encoded_path || self.url.contains('?') { return None; }
        let (asset, extension) = self.path.strip_prefix('/')?.rsplit_once('.')?;
        let format = media_format(extension)?;
        let giphy = matches!(self.host.as_str(), "media.giphy.com" | "media0.giphy.com" | "media1.giphy.com"
            | "media2.giphy.com" | "media3.giphy.com" | "media4.giphy.com");
        let allowed = match self.host.as_str() {
            "media.tenor.com" | "c.tenor.com" => asset.split_once('/')
                .is_some_and(|(id, name)| id.len() >= 6 && media_token(id, 64) && media_token(name, 100)),
            "i.imgur.com" => asset.len() >= 5 && media_token(asset, 12),
            "gif.fxtwitter.com" => extension.eq_ignore_ascii_case("webp")
                && asset.strip_prefix("tweet_video/").is_some_and(|id| id.len() >= 8 && media_token(id, 32)),
            "cdn.discordapp.com" | "media.discordapp.net" => format == 1 && asset.strip_prefix("emojis/").is_some_and(|id| {
                (15..=20).contains(&id.len()) && id.bytes().all(|digit| digit.is_ascii_digit())
            }),
            _ if giphy => {
                asset.strip_prefix("media/").and_then(|media| media.split_once('/')).is_some_and(|(id, name)| {
                    id.len() >= 3 && media_token(id, 48) && matches!(name, "giphy" | "giphy_s" | "giphy-downsized" | "200" | "200w" | "200_s" | "200w_s")
                })
            }
            _ => false,
        };
        allowed.then(|| (self.clone(), format))
    }

    fn label(&self) -> String {
        let leaf = self.path.rsplit('/').next().unwrap_or_default().replace(['_', '-'], " ");
        let caption = leaf.trim().chars().take(68).collect::<String>();
        if caption.is_empty() || caption == self.host { return self.host.clone(); }
        let ellipsis = if leaf.trim().chars().count() > 68 { "…" } else { "" };
        format!("{caption}{ellipsis} · {}", self.host)
    }
}

impl Gif {
    pub fn new(url: &str, src: &str, width: u32, height: u32) -> Option<Self> {
        let link = PublicLink::parse(url)?;
        let preview = PublicLink::parse(src).filter(PublicLink::media_host);
        Some(Self { link, preview, width, height })
    }

    pub fn from_picker(url: &str, src: Option<&str>, width: u32, height: u32) -> Option<Self> {
        Self::new(url, src.unwrap_or_default(), width.min(MAX_DIMENSION), height.min(MAX_DIMENSION))
    }

    pub fn from_collection(url: &str, src: Option<&str>, width: u64, height: u64) -> Option<Self> {
        let width = u32::try_from(width).ok()?;
        let height = u32::try_from(height).ok()?;
        if !preview_dimensions(width, height) { return None; }
        let link = PublicLink::parse(url)?;
        let direct = link.collection_media();
        let source = src.and_then(PublicLink::parse).and_then(|source| source.collection_media());
        let (preview, format) = match (source, direct) {
            (Some((_, 2)), Some((image, 1))) => (image, 1),
            (Some(source), _) | (None, Some(source)) => source,
            (None, None) => return None,
        };
        // The image-only gallery can fall back to the post URL for a video source.
        if format == 2 && link.media_host() && link.image() { return None; }
        Some(Self { link, preview: Some(preview), width, height })
    }

    pub fn dimensions(&self) -> (u32, u32) { (self.width, self.height) }

    pub fn url(&self) -> &str { &self.link.url }

    pub fn preview_url(&self) -> Option<&str> {
        self.preview.as_ref().map(|link| link.url.as_str())
    }

    pub fn share_preview(&self) -> Option<(&str, u32, u32, u8)> {
        self.preview.iter().chain(self.link.media_host().then_some(&self.link)).find_map(|link| {
            let format = media_format(link.path.rsplit_once('.')?.1)?;
            Some((&link.url[..], self.width.min(MAX_DIMENSION), self.height.min(MAX_DIMENSION), format))
        })
    }

    pub fn label(&self) -> String { self.link.label() }

    pub fn thumbnail(&self, max_width: u32, max_height: u32) -> Option<Image<'_>> {
        let link = self.preview.iter().chain(self.link.media_host().then_some(&self.link)).find(|link| link.image())?;
        let (width, height) = (self.width, self.height);
        if !preview_dimensions(width, height) { return None; }
        let scale = (f64::from(max_width) / f64::from(width))
            .min(f64::from(max_height) / f64::from(height)).min(1.0);
        Some(Image {
            url: &link.url,
            width: (f64::from(width) * scale).round().max(1.0) as u32,
            height: (f64::from(height) * scale).round().max(1.0) as u32,
        })
    }

    fn search_value(&self, mode: Mode) -> String {
        let link = &self.link;
        let value = if matches!(link.host.as_str(), "media.discordapp.net" | "tenor.com") {
            link.encoded_path.rsplit('/').next().unwrap_or_default()
        } else { &link.encoded_path };
        match mode {
            Mode::Url => link.url.clone(),
            Mode::Path => value.to_owned(),
            Mode::HostAndPath => format!("{} {value}", link.host),
        }.replace("%20", " ").replace(['_', '-'], " ").to_lowercase()
    }
}

fn preview_dimensions(width: u32, height: u32) -> bool {
    (1..=MAX_DIMENSION).contains(&width) && (1..=MAX_DIMENSION).contains(&height)
        && width * height <= MAX_PREVIEW_PIXELS
}

pub fn normalized_public_url(url: &str) -> bool {
    PublicLink::parse(url).is_some_and(|link| link.url == url)
}

pub fn canonical_public_url(url: &str) -> Option<String> {
    PublicLink::parse(url).map(|link| link.url)
}

#[cfg(target_arch = "wasm32")]
pub fn link_label(url: &str) -> Option<String> {
    PublicLink::parse(url).map(|link| link.label())
}

pub fn favorite_position(gifs: &[Gif], picker_url: &str) -> Option<usize> {
    let url = canonical_public_url(picker_url)?;
    gifs.iter().position(|gif| gif.url() == url)
}

pub fn library<R>(rows: Vec<R>, convert: impl Fn(R) -> Option<Gif>) -> Result<Vec<Gif>, LibraryError> {
    if rows.len() > MAX_ROWS { return Err(LibraryError::TooMany); }
    let had_rows = !rows.is_empty();
    let mut seen = HashSet::new();
    let gifs: Vec<Gif> = rows.into_iter().filter_map(convert).filter(|gif| seen.insert(gif.url().to_owned())).collect();
    if had_rows && gifs.is_empty() { return Err(LibraryError::NoPublicLinks); }
    Ok(gifs)
}

pub fn favorites_export<'a>(urls: impl ExactSizeIterator<Item = &'a str>) -> Result<FavoritesExport, ExportError> {
    let rows = urls.len();
    if rows == 0 { return Err(ExportError::Empty); }
    if rows > MAX_ROWS { return Err(ExportError::TooMany); }
    let mut seen = HashSet::new();
    let mut text = String::new();
    for url in urls.filter_map(canonical_public_url) {
        if seen.contains(&url) { continue; }
        let separator = usize::from(!text.is_empty());
        if text.len() + separator + url.len() > MAX_EXPORT_BYTES { return Err(ExportError::TooLarge); }
        if separator != 0 { text.push('\n'); }
        text.push_str(&url);
        seen.insert(url);
    }
    if seen.is_empty() { return Err(ExportError::NoPublicLinks); }
    Ok(FavoritesExport { text, count: seen.len(), skipped: rows - seen.len() })
}

fn score(term: &str, candidate: &str) -> Option<i32> {
    let mut expected = term.encode_utf16();
    let mut next = expected.next()?;
    let mut matches = 0;
    for (index, character) in candidate.encode_utf16().enumerate() {
        if character == next {
            matches += 1;
            match expected.next() {
                Some(needed) => next = needed,
                None => return Some(2 * matches - index as i32 - 1),
            }
        }
    }
    None
}

pub fn results(gifs: &[Gif], term: &str, mode: Mode) -> Vec<usize> {
    if term.is_empty() { return (0..gifs.len()).collect(); }
    let mut ranked: Vec<_> = gifs.iter().enumerate().filter_map(|(index, gif)| {
        score(term, &gif.search_value(mode)).map(|rank| (std::cmp::Reverse(rank), index))
    }).collect();
    ranked.sort_unstable();
    ranked.into_iter().map(|(_, index)| index).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collection_previews_use_known_static_paths_even_when_the_post_link_is_different() {
        let fx = "https://gif.fxtwitter.com/tweet_video/HQoRP4IbwAAzfCG.webp";
        assert_eq!(Gif::from_collection(fx, None, 480, 300).unwrap().preview_url(), Some(fx));

        let post = "https://giphy.com/gifs/dog-1234";
        let cdn = "https://media3.giphy.com/media/AbcD1234/giphy.gif";
        let tracked = format!("{cdn}?rid=giphy.gif&ct=g&cid=profile_lookup");
        let gif = Gif::from_collection(post, Some(cdn), 400, 200).unwrap();
        assert_eq!(gif.url(), post);
        assert_eq!(gif.thumbnail(160, 96).unwrap().url, cdn);
        assert_eq!(Gif::from_collection(cdn, Some(&tracked), 400, 200).unwrap().preview_url(), Some(cdn));

        for src in [
            tracked.as_str(),
            "https://media3.giphy.com/media/v1.Y2lkPT_A/AbcD1234/giphy.gif",
            "https://media.giphy.com/redirect/a1b2/giphy.gif",
            "https://media3.giphy.com/media/a1b2/giphy.gif?redirect=https://localhost",
            "https://media.tenor.com/V18CdgaqAAAC/cat%2Fwave.gif",
            "https://i.imgur.com.subdomain.net/a9BcD.gif",
            "https://media.discordapp.net/external/redirect/cat.gif",
            "https://cdn.discordapp.com/attachments/111/222/private.gif",
            "https://cdn.discordapp.com/emojis/111222333444555666.gif?ex=aaa&hm=secret",
        ] {
            assert!(Gif::from_collection(post, Some(src), 400, 200).is_none());
        }

        let unapproved_image_link = "https://media.discordapp.net/external/redirect/cat.gif";
        let video = "https://media3.giphy.com/media/AbcD1234/giphy.mp4";
        assert!(Gif::from_collection(unapproved_image_link, Some(video), 400, 200).is_none());
    }

    fn gif(url: &str) -> Gif { Gif::new(url, "", 200, 100).unwrap() }

    #[test]
    fn preserves_classic_ranking_and_search_modes() {
        let gifs = [
            gif("https://tenor.com/view/sad-cat?occasion=birthday"),
            gif("https://other.invalidated.com/tenor/slow-cat"),
            gif("https://tenor.com/view/cat_dance"),
            gif("https://tenor.com/view/cat%20party"),
        ];
        assert_eq!(results(&gifs, "", Mode::HostAndPath), [0, 1, 2, 3]);
        assert_eq!(results(&gifs, "cat", Mode::Path), [2, 3, 0, 1]);
        assert_eq!(results(&gifs, "birthday", Mode::Url), [0]);
        assert!(results(&gifs, "birthday", Mode::HostAndPath).is_empty());
        assert_eq!(results(&gifs, "tenor", Mode::Path), [1]);
        assert_eq!(results(&gifs, "CAT PARTY".to_lowercase().as_str(), Mode::Path), [3]);
        assert_eq!(gifs[0].label(), "sad cat · tenor.com");
        assert_eq!(Mode::from_setting("unknown"), Mode::HostAndPath);
        assert_eq!(Mode::from_setting("path").label(), "Chemin");
    }

    #[test]
    fn bounds_queries_and_rejects_bidi_or_multiline_input() {
        assert_eq!(query("  CAFÉ  ").as_deref(), Some("café"));
        assert!(query(&"😀".repeat(60)).is_some());
        assert!(query(&"😀".repeat(61)).is_none());
        assert!(query("query\nextra").is_none());
        assert!(query("query\u{202e}hidden").is_none());
    }

    #[test]
    fn validates_forwarded_links_and_never_uses_private_or_signed_media() {
        for unsafe_url in [
            "http://tenor.com/view/cat", "https://user@tenor.com/cat", "https://tenor.com:8443/cat",
            "https://localhost/cat", "https://127.0.0.1/cat", "https://room.home.arpa/cat",
            "https://tenor.com/%2e%2e/cat", "https://tenor.com/%0acat.gif", "https://tenor.com/%zz.gif",
            "https://cdn.discordapp.com/attachments/1/2/cat.gif?h%6D=secret",
            "https://media.discordapp.net/ephemeral-attachments/1/2/cat.gif",
            "https://images-ext-1.discordapp.net/external/xyz/https/cdn.discordapp.com/attachments/1/2/cat.gif%3fhm%3dsecret",
        ] {
            assert!(Gif::new(unsafe_url, "", 20, 20).is_none(), "{unsafe_url}");
        }
        let safe = Gif::new("HTTPS://TENOR.COM./view/hello#discard", "https://cdn.example.com/cat.gif", 300, 100).unwrap();
        assert_eq!(safe.url(), "https://tenor.com/view/hello");
        assert_eq!(safe.preview_url(), None);
        assert_eq!(safe.thumbnail(144, 96), None);
    }

    #[test]
    fn only_approved_images_with_bounded_dimensions_are_previewed() {
        let url = "https://x.com/status/1";
        let webp = "https://gif.fxtwitter.com/tweet_video/example.webp";
        let allowed = Gif::new(url, webp, 720, 360).unwrap();
        assert_eq!(allowed.preview_url(), Some(webp));
        assert_eq!(allowed.thumbnail(144, 96), Some(Image { url: webp, width: 144, height: 72 }));
        let video = Gif::new(url, "https://media.tenor.com/cat.mp4", 720, 360).unwrap();
        assert!(video.preview_url().is_some());
        assert!(video.thumbnail(144, 96).is_none());
        assert!(Gif::new(url, webp, 0, 360).unwrap().thumbnail(144, 96).is_none());
        assert!(Gif::new(url, webp, 10_000, 10_000).unwrap().thumbnail(144, 96).is_none());
    }

    #[test]
    fn the_library_bounds_and_deduplicates_before_search() {
        let convert = |url| Gif::new(url, "", 40, 20);
        let results = library(vec!["https://x.com/1", "https://x.com/1#again", "https://x.com/2"], convert).unwrap();
        assert_eq!(results.iter().map(Gif::url).collect::<Vec<_>>(), ["https://x.com/1", "https://x.com/2"]);
        assert_eq!(library(vec!["https://localhost/fake"], convert), Err(LibraryError::NoPublicLinks));
        assert_eq!(library(vec!["https://x.com/1"; MAX_ROWS + 1], convert), Err(LibraryError::TooMany));
    }

    #[test]
    fn exports_public_favorite_urls_in_discord_order_one_per_line() {
        let urls = [
            "HTTPS://GIPHY.COM/gifs/second?cid=abc#ignored",
            "https://giphy.com/gifs/first",
            "https://giphy.com/gifs/second?cid=abc",
            "https://localhost/a.gif",
            "https://cdn.discordapp.com/attachments/1/2/gif.webp?ex=1&is=2&hm=secret",
            "https://giphy.com/first%0Ahttps%3A%2F%2Ffake.com",
        ];
        let expected = FavoritesExport {
            text: "https://giphy.com/gifs/second?cid=abc\nhttps://giphy.com/gifs/first".to_owned(),
            count: 2,
            skipped: 4,
        };
        assert_eq!(favorites_export(urls.into_iter()), Ok(expected));
    }

    #[test]
    fn blocks_empty_and_oversized_exports_without_partial_output() {
        assert_eq!(favorites_export(std::iter::empty()), Err(ExportError::Empty));
        assert_eq!(favorites_export(["https://192.168.1.1/cat.gif"].into_iter()), Err(ExportError::NoPublicLinks));
        let overflow = vec!["https://giphy.com/a"; MAX_ROWS + 1];
        assert_eq!(favorites_export(overflow.into_iter()), Err(ExportError::TooMany));
        let filler = "x".repeat(2_000);
        let large: Vec<_> = (0..MAX_ROWS).map(|id| format!("https://giphy.com/{filler}/{id}")).collect();
        assert_eq!(favorites_export(large.iter().map(String::as_str)), Err(ExportError::TooLarge));
    }

    #[test]
    fn picker_match_requires_the_favorite_post_url_and_ignores_preview_metadata() {
        let gifs = [
            Gif::new("https://tenor.com/view/cat", "https://media.tenor.com/cat.gif", 200, 100).unwrap(),
            gif("https://tenor.com/view/dog?locale=fr"),
        ];
        assert_eq!(favorite_position(&gifs, "HTTPS://TENOR.COM./view/cat#picker"), Some(0));
        assert_eq!(favorite_position(&gifs, "https://tenor.com/view/dog?locale=fr"), Some(1));
        assert_eq!(favorite_position(&gifs, "https://tenor.com/view/dog?locale=en"), None);
        assert_eq!(favorite_position(&gifs, "https://media.tenor.com/cat.gif"), None);
        assert_eq!(favorite_position(&gifs, "https://cdn.discordapp.com/attachments/1/2/cat.gif?hm=secret"), None);
    }

    #[test]
    fn binding_requires_the_same_verified_account_and_composer_place() {
        let place = Scope::new(Some(101), Some(42), None).unwrap();
        assert!(place.can_insert());
        assert_ne!(Some(place), Scope::new(Some(102), Some(42), None));
        assert_ne!(Some(place), Scope::new(Some(101), Some(43), None));
        assert_ne!(Some(place), Scope::new(Some(101), Some(42), Some(7)));
        assert!(!Scope::new(Some(101), None, None).unwrap().can_insert());
        assert!(Scope::new(None, Some(42), None).is_none());
        assert!(Scope::new(Some(0), Some(42), None).is_none());
        assert!(Scope::new(Some(101), Some(0), None).is_none());
        assert!(Scope::new(Some(101), Some(42), Some(0)).is_none());
    }

    #[test]
    fn quick_insert_requires_the_results_event_and_current_composer_to_share_a_scope() {
        let place = Scope::new(Some(101), Some(42), Some(7)).unwrap();
        let switched_account = Scope::new(Some(102), Some(42), Some(7));
        let switched_channel = Scope::new(Some(101), Some(43), Some(7));
        let no_composer = Scope::new(Some(101), None, None).unwrap();
        assert!(place.allows_insert(Some(place), Some(place)));
        assert!(!place.allows_insert(Some(place), switched_account));
        assert!(!place.allows_insert(switched_channel, Some(place)));
        assert!(!place.allows_insert(None, Some(place)));
        assert!(!no_composer.allows_insert(Some(no_composer), Some(no_composer)));
    }
}
