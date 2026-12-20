/* SPDX-License-Identifier: GPL-3.0-or-later */

use regex::{RegexSet, RegexSetBuilder};

pub struct Rules {
    patterns: RegexSet,
    ignore_new: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Display {
    Keep,
    Placeholder,
    Ignore,
}

impl Rules {
    pub fn compile(input: &str, regex: bool, sensitive: bool, ignore_new: bool) -> Result<Option<Self>, &'static str> {
        if input.len() > 8192 {
            return Err("Liste trop longue (8 Kio maximum).");
        }
        let mut patterns = Vec::new();
        // Preserve commas inside Classic character classes, quantifiers and escapes.
        let mut escaped = false;
        let mut class = false;
        let mut repeat = false;
        let entries = input.split(|ch| {
            if ch == '\n' {
                (class, repeat, escaped) = (false, false, false);
                return true;
            }
            if regex {
                if escaped {
                    escaped = false;
                    return false;
                }
                match ch {
                    '\\' => escaped = true,
                    '[' => class = true,
                    ']' => class = false,
                    '{' if !class => repeat = true,
                    '}' if !class => repeat = false,
                    _ => {}
                }
            }
            ch == ',' && !class && !repeat
        });
        for entry in entries.map(str::trim).filter(|s| !s.is_empty()) {
            if patterns.len() >= 128 || entry.len() > 512 {
                return Err("Limite de 128 motifs de 512 octets chacun.");
            }
            let pattern = if regex {
                entry.to_string()
            } else {
                let word = |c: char| c.is_alphanumeric() || c == '_';
                let start = if entry.starts_with(word) { r"\b" } else { "" };
                let end = if entry.ends_with(word) { r"\b" } else { "" };
                format!("{start}{}{end}", regex::escape(entry))
            };
            patterns.push(pattern);
        }
        if patterns.is_empty() {
            return Ok(None);
        }
        let patterns = RegexSetBuilder::new(patterns)
            .size_limit(2 * 1024 * 1024)
            .dfa_size_limit(1024 * 1024)
            .case_insensitive(!sensitive)
            .build()
            .map_err(|_| "Expression invalide, non prise en charge ou trop complexe.")?;
        if patterns.is_match("") {
            return Err("Un motif reconnaît le texte vide.");
        }
        Ok(Some(Self { patterns, ignore_new }))
    }

    pub fn display<'a>(&self, account: u64, author: Option<u64>, created: bool, fields: impl Iterator<Item = &'a str>) -> Display {
        if account == 0 || author.is_none_or(|id| id == 0 || id == account) {
            return Display::Keep;
        }
        if fields.filter(|s| !s.is_empty() && s.len() <= 65536).any(|s| self.patterns.is_match(s)) {
            if created && self.ignore_new { Display::Ignore } else { Display::Placeholder }
        } else {
            Display::Keep
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Display::*;

    #[test]
    fn literals_respect_unicode_boundaries_case_and_punctuation() {
        let rules = Rules::compile(" , été, C++,\n[spoiler], chat", false, false, true).unwrap().unwrap();
        for text in ["ÉTÉ !", "du C++", "[spoiler]", "un chat."] {
            assert_eq!(rules.display(1, Some(2), true, [text].into_iter()), Ignore);
        }
        for text in ["château", "intérêt", "chats", "achat", "spoiler", "abC++"] {
            assert_eq!(rules.display(1, Some(2), true, [text].into_iter()), Keep);
        }
        let strict = Rules::compile("Été", false, true, true).unwrap().unwrap();
        assert_eq!(strict.display(1, Some(2), true, ["été"].into_iter()), Keep);
    }

    #[test]
    fn regex_commas_survive_classic_import_and_fields_never_join() {
        let rules = Rules::compile(r"^a{2,4}$,foo[,;]bar,x\,y,fin début", true, false, false).unwrap().unwrap();
        for text in ["aaa", "foo,bar", "foo;bar", "x,y"] {
            assert_eq!(rules.display(1, Some(2), true, ["", text].into_iter()), Placeholder);
        }
        assert_eq!(rules.display(1, Some(2), true, ["fin", "début"].into_iter()), Keep);
    }

    #[test]
    fn no_self_filter_no_unverified_author_and_no_history_holes() {
        let rules = Rules::compile("test", false, true, true).unwrap().unwrap();
        for (account, author) in [(1, None), (1, Some(0)), (1, Some(1)), (0, Some(2))] {
            assert_eq!(rules.display(account, author, true, ["test"].into_iter()), Keep);
        }
        assert_eq!(rules.display(1, Some(2), false, ["", "test"].into_iter()), Placeholder);
        assert_eq!(rules.display(1, Some(2), true, ["test"].into_iter()), Ignore);
    }

    #[test]
    fn invalid_or_expensive_expressions_fail_without_exposing_the_filter() {
        assert!(Rules::compile(" , \n ", false, false, false).unwrap().is_none());
        for value in ["secret[", "(?=secret)", "^$", "a*", &"a".repeat(513), &"a,".repeat(129), &"b".repeat(8193)] {
            let error = Rules::compile(value, true, false, false).err().unwrap();
            assert!(!error.contains("secret"));
        }
    }
}
