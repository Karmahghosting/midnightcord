/* SPDX-License-Identifier: GPL-3.0-or-later */

use regex::Regex;

use crate::detector::{Detector, Inspection};

pub(crate) struct Redaction {
    detector: Detector,
    links: Regex,
    signed_query: Regex,
    discord_attachment: Regex,
    credentials: Regex,
    cloud_credential: Regex,
    timestamp: Regex,
}

impl Redaction {
    pub(crate) fn new() -> Result<Self, regex::Error> {
        Ok(Self {
            detector: Detector::new()?,
            links: Regex::new(r#"(?i)https?://[^\s<>"'()]+"#)?,
            signed_query: Regex::new(r"(?i)[?&](?:hm|sig(?:nature)?|x-amz-signature|x-goog-signature)=")?,
            discord_attachment: Regex::new(r"(?i)^https://(?:cdn\.discordapp\.com|media\.discordapp\.net)/(?:ephemeral-)?attachments/")?,
            credentials: Regex::new(r"(?i)^https?://(?:[^/?#]*@|(?:(?:canary|ptb)\.)?discord(?:app)?\.com/api/(?:v\d+/)?webhooks/)")?,
            cloud_credential: Regex::new(r"(?i)\b(?:(?:mc1|mct1|mct-link|mcl[12])\.[A-Za-z0-9_-]{22,}|mcc1-[A-Za-z0-9_-]{43})\b")?,
            timestamp: Regex::new(r"\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})\z")?,
        })
    }

    pub(crate) fn safe_text(&self, text: &str, max_units: usize) -> Option<String> {
        if text.encode_utf16().take(max_units + 1).count() > max_units
            || self.cloud_credential.is_match(text) || self.detector.inspect(text) != Inspection::Clean
            || self.links.find_iter(text).any(|link| self.credentials.is_match(link.as_str()))
        {
            return None;
        }
        let safe = self.links.replace_all(text, |matches: &regex::Captures| {
            let link = &matches[0];
            if self.discord_attachment.is_match(link) || self.signed_query.is_match(link) {
                link.split(['?', '#']).next().unwrap_or(link).to_owned()
            } else {
                link.to_owned()
            }
        });
        Some(safe.into_owned())
    }

    pub(crate) fn timestamp(&self, text: String) -> Option<String> {
        (text.len() <= 40 && self.timestamp.is_match(&text)).then_some(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_visible_text_and_removes_only_signed_url_suffixes() {
        let redaction = Redaction::new().unwrap();
        let text = "Docs https://example.invalid/path?q=rust puis https://cdn.discordapp.com/attachments/1/2/file.png?ex=0&hm=dummy#detail et https://example.invalid/file?X-Goog-Signature=dummy";
        assert_eq!(redaction.safe_text(text, 8000).unwrap(), "Docs https://example.invalid/path?q=rust puis https://cdn.discordapp.com/attachments/1/2/file.png et https://example.invalid/file");
        assert!(redaction.safe_text("😀😀", 3).is_none());
        assert!(redaction.timestamp("2026-03-16T12:15:00.000+01:00".into()).is_some());
        assert!(redaction.timestamp("2026-03-16T12:15:00Z\n".into()).is_none());
    }

    #[test]
    fn excludes_cloud_credentials_webhooks_and_common_secret_assignments() {
        let redaction = Redaction::new().unwrap();
        for value in ["mcl1.abcdefghijklmnopqrstuvwx", "https://discord.com/api/v10/webhooks/123/fake-token",
            "https://login:syntheticpassword@example.invalid/", "client_secret=synthetic-012345-xyz"] {
            assert!(redaction.safe_text(value, 8000).is_none());
        }
    }
}
