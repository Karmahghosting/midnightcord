/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::LazyLock;

use regex::{Regex, RegexBuilder};

use crate::markup::protected_ranges;

const DEFAULT: &[(&str, &str)] = &[
    ("j", "Joking"),
    ("hj", "Half Joking"),
    ("s", "Sarcastic"),
    ("sarc", "Sarcastic"),
    ("gen", "Genuine"),
    ("g", "Genuine"),
    ("genq", "Genuine Question"),
    ("gq", "Genuine Question"),
    ("srs", "Serious"),
    ("nsrs", "Non-Serious"),
    ("pos", "Positive Connotation"),
    ("pc", "Positive Connotation"),
    ("neu", "Neutral Connotation"),
    ("neg", "Negative Connotation"),
    ("nc", "Negative Connotation"),
    ("p", "Platonic"),
    ("r", "Romantic"),
    ("a", "Alterous"),
    ("c", "Copypasta"),
    ("l", "Lyrics"),
    ("ly", "Lyrics"),
    ("lh", "Light-Hearted"),
    ("nm", "Not Mad"),
    ("lu", "A Little Upset"),
    ("nbh", "Not Directed At Anybody Here"),
    ("nay", "Not Directed At You"),
    ("ay", "Directed At You"),
    ("nsb", "Not Subtweeting"),
    ("x", "Sexual Intent"),
    ("sx", "Sexual Intent"),
    ("nx", "Non-Sexual Intent"),
    ("nsx", "Non-Sexual Intent"),
    ("rh", "Rhetorical Question"),
    ("rt", "Rhetorical Question"),
    ("t", "Teasing"),
    ("ij", "Inside Joke"),
    ("m", "Metaphorically"),
    ("li", "Literally"),
    ("hyp", "Hyperbole"),
    ("ex", "Exaggeration"),
    ("f", "Fake"),
    ("q", "Quote"),
    ("th", "Threat"),
    ("cb", "Clickbait"),
    ("ref", "Reference"),
    ("nf", "Not Forced"),
    ("nbr", "Not Being Rude"),
    ("ot", "Off-Topic"),
    ("nj", "Not Joking"),
    ("naj", "Not A Joke"),
];

const MAX_TEXT: usize = 8_000;
const MAX_CONFIG: usize = 8_192;
const MAX_CUSTOM: usize = 64;
const DISPLAYED: usize = 8;

static RESERVED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{C}\u{2028}\u{2029}]").unwrap());

#[derive(Clone, Copy, Default)]
struct Mark {
    index: u8,
    capitals: u64,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Marks {
    found: [Mark; DISPLAYED],
    count: usize,
}

pub(crate) struct Rules {
    prefix: String,
    definitions: Vec<(String, String)>,
    pattern: Regex,
}

fn accepted(value: &str, max: usize) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= max && !RESERVED.is_match(value)
}

fn definitions(raw: &str) -> Vec<(String, String)> {
    let mut defaults: BTreeMap<_, _> = DEFAULT.iter().map(|(key, value)| ((*key).to_owned(), (*value).to_owned())).collect();
    if raw.len() <= MAX_CONFIG * 3 && raw.encode_utf16().count() <= MAX_CONFIG {
        let custom: BTreeMap<_, _> = raw.split(';').take(MAX_CUSTOM).filter_map(|entry| {
            let (name, value) = entry.split_once('=')?;
            let name = name.trim().to_lowercase();
            let value = value.trim();
            (name != "_" && accepted(&name, 48) && !name.chars().any(char::is_whitespace) && accepted(value, 120))
                .then(|| (name, value.to_owned()))
        }).collect();
        for (alias, value) in custom.iter().filter(|(name, _)| name.starts_with('_')) {
            defaults.insert(alias[1..].to_owned(), value.clone());
        }
        for (name, value) in custom.into_iter().filter(|(name, _)| !name.starts_with('_')) {
            defaults.insert(name, value);
        }
    }
    defaults.into_iter().collect()
}

impl Rules {
    pub(crate) fn new(prefix: &str, definitions_text: &str) -> Result<Self, regex::Error> {
        let prefix = if prefix.len() <= 48 && accepted(prefix, 16) && !prefix.chars().any(char::is_whitespace) {
            prefix
        } else {
            "/"
        };
        let definitions = definitions(definitions_text);
        let mut names: Vec<_> = definitions.iter().map(|(key, _)| key.as_str()).collect();
        names.sort_by_key(|name| std::cmp::Reverse(name.len()));
        let alternatives = names.into_iter().map(regex::escape).collect::<Vec<_>>().join("|");
        let escaped_prefix = if prefix.contains(['*', '_', '~', '\x60', '|']) { r"\\?" } else { "" };
        let pattern = RegexBuilder::new(&format!(
            r"(?:^|\s)({escaped_prefix}{}({alternatives}))(?:$|[^\p{{L}}\p{{M}}\p{{N}}_/])",
            regex::escape(prefix),
        )).case_insensitive(true).build()?;
        Ok(Self { prefix: prefix.to_owned(), definitions, pattern })
    }

    pub(crate) fn find(&self, content: &str) -> Option<Marks> {
        if content.len() > MAX_TEXT * 3 || content.encode_utf16().count() > MAX_TEXT {
            return None;
        }
        let mut offset = 0;
        let mut output = Marks::default();
        let mut protected = None;
        while let Some(captures) = self.pattern.captures_at(content, offset) {
            let marker = captures.get(1)?;
            let label = captures.get(2)?;
            offset = label.end();
            let protected = protected.get_or_insert_with(|| protected_ranges(content)).as_slice();
            let next_span = protected.partition_point(|range| range.end <= marker.start());
            if protected.get(next_span).is_some_and(|range| range.start < marker.end()) { continue; }
            let key = label.as_str().to_lowercase();
            let Ok(index) = self.definitions.binary_search_by(|(name, _)| name.cmp(&key)) else { continue; };
            let index = u8::try_from(index).ok()?;
            if output.found[..output.count].iter().any(|mark| mark.index == index) { continue; }
            let capitals = if label.as_str().is_ascii() {
                label.as_str().bytes().enumerate().fold(0, |mask, (position, byte)| {
                    mask | (u64::from(byte.is_ascii_uppercase()) << position)
                })
            } else {
                0
            };
            output.found[output.count] = Mark { index, capitals };
            output.count += 1;
            if output.count == DISPLAYED { break; }
        }
        (output.count != 0).then_some(output)
    }

    pub(crate) fn describe(&self, marks: Marks) -> Option<String> {
        if marks.count == 0 { return None; }
        marks.found[..marks.count].iter().map(|mark| {
            let (name, value) = self.definitions.get(usize::from(mark.index))?;
            let shown = if mark.capitals != 0 {
                Cow::Owned(name.bytes().enumerate().map(|(offset, byte)| {
                    char::from(if mark.capitals & (1 << offset) != 0 { byte.to_ascii_uppercase() } else { byte })
                }).collect::<String>())
            } else {
                Cow::Borrowed(name.as_str())
            };
            Some(format!("{}{shown} — {value}", self.prefix))
        }).collect::<Option<Vec<_>>>().map(|labels| labels.join(" · "))
    }
}

#[cfg(test)]
mod tests {
    use super::Rules;

    fn show(prefix: &str, custom: &str, text: &str) -> Option<String> {
        let rules = Rules::new(prefix, custom).unwrap();
        rules.find(text).and_then(|marks| rules.describe(marks))
    }

    #[test]
    fn recognizes_whole_indicators_and_preserves_ascii_casing_and_display_order() {
        assert_eq!(show("/", "", "/GQ! /sarc, /SRS /srs /ly").as_deref(),
            Some("/GQ — Genuine Question · /sarc — Sarcastic · /SRS — Serious · /ly — Lyrics"));
        assert_eq!(show("/", "", "a/j /jk /j/path /j_ /jé /j\u{301} /j2"), None);
        let many = show("/", "", "/j /hj /s /gen /srs /pos /neg /neu /nbh").unwrap();
        assert_eq!(many.split(" · ").count(), 8);
        assert!(show("/", "", &format!("/j{}", " ".repeat(8_000))).is_none());
    }

    #[test]
    fn supports_custom_definitions_aliases_and_escaped_markdown_prefixes() {
        assert_eq!(show("++", " jk=Pour rire; _srs=Très sérieux; _gq=Question = réelle; srs=Sérieux", "++JK ++srs ++gq /j")
            .as_deref(), Some("++JK — Pour rire · ++srs — Sérieux · ++gq — Question = réelle"));
        assert_eq!(show("*", "jk=Amical; _s=Ironie; _z=Alias; z=Priorité", "\\*jk *s *Z *sarc")
            .as_deref(), Some("*jk — Amical · *s — Ironie · *Z — Priorité · *sarc — Sarcastic"));
        assert_eq!(show("", "j=Changé\u{202e}; _= ; __proto__=Chaîne ordinaire", "/j").as_deref(), Some("/j — Joking"));
    }

    #[test]
    fn skips_hidden_links_spoilers_and_code_but_keeps_visible_neighbors() {
        let hidden = [
            "\x60inline /j\x60",
            "\x60\x60\x60js\n  const code = '\x60\x60\x60';\n  /gen\n\x60\x60\x60",
            "[hidden /srs](https://example.test/a_(b))",
            "[link /hj [inner]](https://example.test/j)",
            "<https://example.test/j>",
            "https://example.test/srs",
            "||hidden /ly||",
        ].join("\n");
        assert_eq!(show("/", "", &hidden), None);
        assert_eq!(show("/", "", &(hidden + "\n/gq")).as_deref(), Some("/gq — Genuine Question"));
        assert_eq!(show("/", "", "|| /srs\\|| /j || /g").as_deref(), Some("/g — Genuine"));
        assert_eq!(show("/", "", "\x60\x60\x60js\n/srs"), None);
        assert_eq!(show("/", "", "[look /j] (https://example.test/hidden) /g").as_deref(), Some("/g — Genuine"));
        assert_eq!(show("http", "", "https://example.test"), None);
    }
}
