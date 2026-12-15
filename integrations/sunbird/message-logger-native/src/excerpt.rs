/* SPDX-License-Identifier: GPL-3.0-or-later */

use regex::Regex;

use crate::detector::{Detector, Inspection};

pub(crate) const MAX_BYTES: usize = 8192;
const MAX_CHARS: usize = 220;

pub(crate) struct VisibleExcerpt {
    pub(crate) text: Option<String>,
    pub(crate) has_link: bool,
}

pub(crate) struct Excerpts {
    detector: Detector,
    spoilers: Regex,
    links: Regex,
    web_link: Regex,
    cloud_key: Regex,
}

impl Excerpts {
    pub(crate) fn new() -> Result<Self, regex::Error> {
        Ok(Self {
            detector: Detector::new()?,
            spoilers: Regex::new(r"(?s)\|\|.*?(?:\|\||\z)")?,
            // Same web-link boundaries as the JS journal. Consuming the final delimiter
            // is enough for the presence check, which does not return the matched text.
            web_link: Regex::new(concat!(
                r"(?:\A|[\s(\[<])(?i-u:(?:https?://|www\.)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*",
                r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?)(?:\z|[/?#\s)>\]]|[.,!;:](?:\z|\s))",
            ))?,
            links: Regex::new(r#"(?i)(?:[a-z][a-z0-9+.-]*://|www\.|discord\.gg/|discord(?:app)?\.com/|mailto:)[^\s<>"'()]+"#)?,
            cloud_key: Regex::new(r"\b(?i)(?:(?:mc1|mcl[12]|mct1|mct-link|mct-team|mct-host|mct-gifs|mct-mgmt)\.[A-Za-z0-9_-]{22,}|mcc1-[A-Za-z0-9_-]{43})\b")?,
        })
    }

    pub(crate) fn prepare(&self, text: &str) -> Option<String> {
        self.prepare_with_link(text)?.text
    }

    pub(crate) fn prepare_with_link(&self, text: &str) -> Option<VisibleExcerpt> {
        if text.len() > MAX_BYTES { return None; }
        let clean: String = text.chars().filter(|ch| {
            (!ch.is_control() || ch.is_whitespace()) && !matches!(*ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        }).collect();
        if self.detector.inspect(&clean) != Inspection::Clean || self.cloud_key.is_match(&clean) { return None; }
        let visible = self.spoilers.replace_all(&clean, "[spoiler masqué]");
        let has_link = self.web_link.is_match(&visible);
        let visible = self.links.replace_all(&visible, "[lien masqué]");
        let plain = visible.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut chars = plain.chars();
        let mut preview: String = chars.by_ref().take(MAX_CHARS).collect();
        if chars.next().is_some() { preview.push('…'); }
        Some(VisibleExcerpt { text: (!preview.is_empty()).then_some(preview), has_link })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_visible_text_and_removes_spoilers_links_and_control_characters() {
        let excerpts = Excerpts::new().unwrap();
        assert_eq!(
            excerpts.prepare("Un  lien https://example.invalid/path?q=123 et ||caché\nsuite||\nfin\u{202e}").unwrap(),
            "Un lien [lien masqué] et [spoiler masqué] fin"
        );
        assert_eq!(excerpts.prepare("bonjour ||fin cachée").unwrap(), "bonjour [spoiler masqué]");
        assert_eq!(excerpts.prepare(&"à".repeat(240)).unwrap().chars().count(), 221);
        assert!(excerpts.prepare(&"x".repeat(MAX_BYTES + 1)).is_none());
    }

    #[test]
    fn no_excerpt_is_retained_if_a_credential_is_found_outside_the_visible_prefix() {
        let excerpts = Excerpts::new().unwrap();
        assert!(excerpts.prepare(&format!("{} client_secret=synthetic-012345-xyz", "x".repeat(250))).is_none());
        assert!(excerpts.prepare("mct-gifs.abcdefghijklmnopqrstuvwxyz012345").is_none());
        assert!(excerpts.prepare("mct-\u{0007}gifs.abcdefghijklmnopqrstuvwxyz012345").is_none());
        assert_eq!(excerpts.prepare("Lien https\u{202e}://example.invalid/path").unwrap(), "Lien [lien masqué]");
        assert!(excerpts.prepare(" \n\t ").is_none());
    }

    #[test]
    fn link_presence_uses_visible_source_text_without_preserving_the_link() {
        let excerpts = Excerpts::new().unwrap();
        let visible = excerpts.prepare_with_link("Lire https://example.invalid/path?fixture=1").unwrap();
        assert!(visible.has_link);
        assert_eq!(visible.text.as_deref(), Some("Lire [lien masqué]"));

        for text in ["(HTTPS://example.invalid:443) fin", "Voir www.example.invalid, merci"] {
            assert!(excerpts.prepare_with_link(text).unwrap().has_link, "{text}");
        }
        for text in [
            "Lire [lien masqué]", "||https://example.invalid||", "||https://example.invalid", "\t\n",
            "ftp://example.invalid", "https:///example.invalid", "https://someone@example.invalid",
        ] {
            let visible = excerpts.prepare_with_link(text).unwrap();
            assert!(!visible.has_link, "{text}");
            assert!(!visible.text.as_deref().is_some_and(|text| text.contains("example.invalid")));
        }
        assert!(excerpts.prepare_with_link("https://example.invalid client_secret=synthetic-012345-xyz").is_none());
    }
}
