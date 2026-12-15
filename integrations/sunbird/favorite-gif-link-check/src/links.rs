/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::HashSet;

pub const BATCH_SIZE: usize = 24;
const MAX_FAVORITES: usize = 5_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Media {
    Gif,
    Webp,
    Mp4,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Link {
    pub url: String,
    media: Media,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Plan {
    pub links: Vec<Link>,
    pub skipped: usize,
}

impl Plan {
    pub fn from_favorites<'a>(rows: impl ExactSizeIterator<Item = (&'a str, &'a str)>) -> Option<Self> {
        let total = rows.len();
        if total > MAX_FAVORITES { return None; }
        let mut seen = HashSet::new();
        let links: Vec<_> = rows.filter_map(|(url, src)| {
            let (url, media) = match media(url) {
                Some(media) => (url, media),
                None => (src, media(src)?),
            };
            seen.insert(url).then(|| Link { url: url.to_owned(), media })
        }).collect();
        Some(Self { skipped: total - links.len(), links })
    }

    pub fn batch(&self, offset: usize) -> &[Link] {
        let remaining = self.links.get(offset..).unwrap_or_default();
        &remaining[..remaining.len().min(BATCH_SIZE)]
    }
}

fn token(text: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&text.len())
        && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn media(url: &str) -> Option<Media> {
    if url.len() > 256 { return None; }
    let (host, path) = url.strip_prefix("https://")?.split_once('/')?;
    let (path, extension) = path.rsplit_once('.')?;
    let kind = match extension {
        "gif" => Media::Gif,
        "webp" => Media::Webp,
        "mp4" => Media::Mp4,
        _ => return None,
    };
    let allowed = match host {
        "media.tenor.com" => path.split_once('/').is_some_and(|(id, name)| token(id, 6, 32) && token(name, 1, 100)),
        "media.giphy.com" | "media0.giphy.com" | "media1.giphy.com" | "media2.giphy.com" | "media3.giphy.com" | "media4.giphy.com" => {
            path.strip_prefix("media/").and_then(|path| path.split_once('/')).is_some_and(|(id, name)| {
                token(id, 3, 48) && matches!(name, "giphy" | "giphy_s" | "giphy-downsized" | "200" | "200w" | "200_s" | "200w_s")
            })
        }
        "i.imgur.com" => token(path, 5, 12),
        "gif.fxtwitter.com" => kind == Media::Webp && path.strip_prefix("tweet_video/").is_some_and(|id| token(id, 8, 32)),
        _ => false,
    };
    allowed.then_some(kind)
}

impl Link {
    pub fn verified(&self, status: u16, headers: &[(String, String)]) -> bool {
        if status != 200 { return false; }
        let expected = match self.media {
            Media::Gif => "image/gif",
            Media::Webp => "image/webp",
            Media::Mp4 => "video/mp4",
        };
        let mut types = headers.iter().filter(|(name, _)| name.eq_ignore_ascii_case("content-type"));
        let Some((_, value)) = types.next() else { return false; };
        let content_type = value.split(';').next().unwrap_or_default().trim();
        content_type.eq_ignore_ascii_case(expected) && types.next().is_none()
            && !headers.iter().any(|(name, value)| {
                name.eq_ignore_ascii_case("content-length") && value.trim().parse::<u64>() == Ok(0)
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_direct_media_in_native_order_with_preview_fallback() {
        let imgur = "https://i.imgur.com/a9BcD.gif";
        let tenor = "https://media.tenor.com/aBCdefGH01/cat-wave.gif";
        let giphy = "https://media2.giphy.com/media/abcd1234/giphy.mp4";
        let fx = "https://gif.fxtwitter.com/tweet_video/HQoRP4IbwAAzfCG.webp";
        let favorites = [
            ("https://tenor.com/view/cat-wave-1", tenor),
            (imgur, giphy),
            (imgur, ""),
            (fx, ""),
            ("https://arbitrary.example/video.gif", ""),
            (giphy, ""),
        ];
        let plan = Plan::from_favorites(favorites.into_iter()).unwrap();
        assert_eq!(plan.links.iter().map(|link| link.url.as_str()).collect::<Vec<_>>(), [tenor, imgur, fx, giphy]);
        assert_eq!(plan.skipped, 2);
    }

    #[test]
    fn refuses_queries_fragments_local_network_and_non_media_routes() {
        for url in [
            "https://media.tenor.com@127.0.0.1/aBCdefGH01/cat.gif",
            "https://media.tenor.com:8443/aBCdefGH01/cat.gif",
            "https://media.tenor.com/aBCdefGH01/cat.gif?redirect=https://localhost/",
            "https://media.tenor.com/aBCdefGH01/cat.gif#fragment",
            "https://media.tenor.com/aBCdefGH01/cat%0a.gif",
            "https://media.tenor.com/aBCdefGH01/../cat.gif",
            "https://media.giphy.com/redirect/abcd1234/giphy.gif",
            "https://media1.giphy.com/media/abcd1234/redirect.gif",
            "https://i.imgur.com/abcd.gif/",
            "https://gif.fxtwitter.com/redirect/HQoRP4IbwAAzfCG.webp",
            "https://gif.fxtwitter.com/tweet_video/HQoRP4IbwAAzfCG.gif",
            "http://i.imgur.com/a9BcD.gif",
            "https://i.imgur.com.other.com/a9BcD.gif",
            "https://127.0.0.1/a9BcD.gif",
            "https://[::1]/a9BcD.gif",
        ] {
            assert!(media(url).is_none(), "{url}");
        }
    }

    #[test]
    fn only_a_success_response_with_the_expected_media_type_is_verified() {
        let link = Link { url: String::new(), media: Media::Webp };
        let header = |value: &str| [("Content-Type".to_owned(), value.to_owned())];
        assert!(link.verified(200, &header("IMAGE/WEBP; charset=binary")));
        assert!(!link.verified(200, &header("text/html")));
        assert!(!link.verified(200, &[]));
        let duplicate = [header("image/webp"), header("text/html")].concat();
        assert!(!link.verified(200, &duplicate));
        let empty_media = [header("image/webp"), [("Content-Length".into(), "0".into())]].concat();
        assert!(!link.verified(200, &empty_media));
        assert!(!link.verified(204, &header("image/webp")));
        assert!(!link.verified(301, &header("image/webp")));
        assert!(!link.verified(429, &header("image/webp")));
    }

    #[test]
    fn batches_cover_the_bounded_library_without_repeating_links() {
        let rows: Vec<_> = (0..51).map(|id| format!("https://i.imgur.com/abc{id:02}.gif")).collect();
        let plan = Plan::from_favorites(rows.iter().map(|url| (url.as_str(), ""))).unwrap();
        assert_eq!(plan.batch(0).len(), 24);
        assert_eq!(plan.batch(24).len(), 24);
        assert_eq!(plan.batch(48).len(), 3);
        assert!(plan.batch(51).is_empty());
        assert!(Plan::from_favorites(std::iter::repeat_n(("", ""), MAX_FAVORITES + 1)).is_none());
    }
}
