/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeMap;

const MAX_RESTRICTED_CHANNELS: usize = 16_384;
const MAX_URL_LENGTH: usize = 2_000;

#[derive(Default)]
pub(crate) struct ChannelPolicy {
    account: Option<u64>,
    restricted: BTreeMap<u64, Option<u64>>,
}

impl ChannelPolicy {
    pub(crate) fn reset(&mut self, account: Option<u64>) {
        self.account = account.filter(|&id| id != 0);
        self.restricted.clear();
    }

    pub(crate) fn observe_account(&mut self, account: Option<u64>) -> bool {
        let account = account.filter(|&id| id != 0);
        if self.account != account {
            self.reset(account);
        }
        account.is_some()
    }

    pub(crate) fn record(&mut self, channel: u64, guild: Option<u64>, kind: Option<u64>, nsfw: Option<bool>) {
        if channel == 0 || self.account.is_none() || guild == Some(0) {
            return;
        }
        if kind.is_some_and(|kind| !matches!(kind, 0 | 2 | 5 | 10 | 11 | 12 | 13 | 15 | 16)) {
            self.remove_channel(channel, guild);
            return;
        }
        let known_guild = self.restricted.get(&channel).copied();
        if known_guild.flatten().is_some_and(|known| guild.is_some_and(|incoming| incoming != known)) {
            return;
        }
        match nsfw {
            Some(false) => self.remove_channel(channel, guild),
            Some(true) if known_guild.is_some() || self.restricted.len() < MAX_RESTRICTED_CHANNELS => {
                self.restricted.insert(channel, guild.or(known_guild.flatten()));
            }
            _ => {}
        }
    }

    pub(crate) fn remove_channel(&mut self, channel: u64, guild: Option<u64>) {
        if self.restricted.get(&channel).is_some_and(|known| guild.is_none() || known.is_none() || *known == guild) {
            self.restricted.remove(&channel);
        }
    }

    pub(crate) fn remove_guild(&mut self, guild: u64) {
        self.restricted.retain(|_, known| *known != Some(guild));
    }

    pub(crate) fn conceal(&self, channel: u64, guild: Option<u64>, all: bool) -> bool {
        self.account.is_some() && channel != 0 && guild != Some(0)
            && (all || self.restricted.get(&channel).is_some_and(|known| guild.is_none() || *known == guild))
    }
}

pub(crate) fn preview_attachment(content_type: Option<&str>, filename: Option<&str>) -> bool {
    if filename.is_some_and(|name| name.starts_with("SPOILER_")) {
        return false;
    }
    let mime = content_type.map(|value| value.split(';').next().unwrap_or_default().trim());
    if let Some(mime) = mime.filter(|mime| !mime.is_empty() && !mime.eq_ignore_ascii_case("application/octet-stream")) {
        return mime.split_once('/').is_some_and(|(family, subtype)| {
            !subtype.is_empty() && (family.eq_ignore_ascii_case("image") || family.eq_ignore_ascii_case("video"))
        });
    }
    filename.and_then(|name| name.rsplit_once('.')).is_some_and(|(stem, ext)| {
        !stem.is_empty() && [
            "apng", "avif", "bmp", "gif", "ico", "jpeg", "jpg", "png", "webp", "m4v", "mov", "mp4", "webm",
        ].iter().any(|known| ext.eq_ignore_ascii_case(known))
    })
}

pub(crate) fn standalone_url(content: &str) -> Option<&str> {
    if content.len() > MAX_URL_LENGTH {
        return None;
    }
    let url = content.trim();
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"))?;
    if rest.is_empty() || rest.starts_with(['/', '?', '#'])
        || url.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | '|' | '`' | '\\'))
    {
        return None;
    }
    Some(url)
}

pub(crate) fn spoiler_text(content: &str, url: &str) -> String {
    let start = content.len() - content.trim_start().len();
    let end = start + url.len();
    format!("{}|| {url} ||{}", &content[..start], &content[end..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restriction_requires_the_exact_channel_and_does_not_infer_dm_age_from_a_guild() {
        let mut policy = ChannelPolicy::default();
        assert!(!policy.conceal(100, Some(10), true));
        assert!(policy.observe_account(Some(1)));
        policy.record(100, Some(10), Some(0), Some(true));
        policy.record(300, None, Some(1), Some(true));
        assert!(policy.conceal(100, Some(10), false));
        assert!(policy.conceal(100, None, false));
        assert!(!policy.conceal(100, Some(20), false));
        assert!(!policy.conceal(200, Some(10), false));
        assert!(!policy.conceal(300, None, false));
        assert!(policy.conceal(300, None, true));
        assert!(!policy.conceal(0, None, true));
    }

    #[test]
    fn rescoping_and_removal_do_not_leak_the_previous_classification() {
        let mut policy = ChannelPolicy::default();
        policy.observe_account(Some(1));
        policy.record(100, Some(10), Some(0), Some(true));
        policy.record(100, Some(10), None, None);
        assert!(policy.conceal(100, Some(10), false));
        policy.record(100, Some(20), Some(0), Some(false));
        assert!(policy.conceal(100, Some(10), false));
        policy.record(100, Some(10), Some(0), Some(false));
        assert!(!policy.conceal(100, Some(10), false));
        policy.record(100, Some(10), Some(0), Some(true));
        policy.remove_guild(10);
        assert!(!policy.conceal(100, Some(10), false));
        policy.record(100, Some(10), Some(0), Some(true));
        policy.observe_account(Some(2));
        assert!(!policy.conceal(100, Some(10), false));
        policy.observe_account(Some(1));
        assert!(!policy.conceal(100, Some(10), false));
        policy.record(100, Some(10), Some(0), Some(true));
        policy.reset(Some(1));
        assert!(!policy.conceal(100, Some(10), false));
        assert!(!policy.observe_account(None));
        assert!(!policy.conceal(100, Some(10), true));
    }

    #[test]
    fn handles_media_and_preserves_existing_spoilers_and_documents() {
        assert!(preview_attachment(Some("VIDEO/WebM; charset=unknown"), Some("blob")));
        assert!(preview_attachment(None, Some("image.GIF")));
        assert!(preview_attachment(Some("application/octet-stream"), Some("clip.mp4")));
        assert!(!preview_attachment(Some("image/png"), Some("SPOILER_test.png")));
        assert!(!preview_attachment(Some("text/plain"), Some("not a preview.png")));
        assert!(!preview_attachment(Some("image/"), None));
        assert!(!preview_attachment(None, Some("notes.txt")));
        assert!(!preview_attachment(None, Some(".png")));
    }

    #[test]
    fn wraps_only_an_exact_standalone_url_once_without_rewriting_surrounding_whitespace() {
        let input = " \thttps://example.invalid/clip.webp?preview=1\n";
        let url = standalone_url(input).unwrap();
        let concealed = spoiler_text(input, url);
        assert_eq!(concealed, " \t|| https://example.invalid/clip.webp?preview=1 ||\n");
        assert!(standalone_url(&concealed).is_none());
        for value in [
            "See https://example.invalid/image.png", "<https://example.invalid/image.png>",
            "`https://example.invalid/image.png`", "https:///bad", "file:///local.png", "https://example.invalid/f|g",
        ] {
            assert!(standalone_url(value).is_none(), "{value}");
        }
    }
}
