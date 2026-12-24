/* SPDX-License-Identifier: GPL-3.0-or-later */

use regex::{RegexSet, RegexSetBuilder};

const FIELD_LIMIT: usize = 65536;
const EMPTY_MATCH: &str = "Un motif reconnaît le texte vide.";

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
    fn entries(input: &str, regex: bool) -> Result<Vec<&str>, &'static str> {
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
            patterns.push(entry);
        }
        Ok(patterns)
    }

    fn build(entries: &[&str], regex: bool, sensitive: bool) -> Result<RegexSet, &'static str> {
        let patterns = entries.iter().map(|&entry| {
            if regex {
                entry.to_string()
            } else {
                let word = |c: char| c.is_alphanumeric() || c == '_';
                let start = if entry.starts_with(word) { r"\b" } else { "" };
                let end = if entry.ends_with(word) { r"\b" } else { "" };
                format!("{start}{}{end}", regex::escape(entry))
            }
        });
        RegexSetBuilder::new(patterns)
            .size_limit(2 * 1024 * 1024)
            .dfa_size_limit(1024 * 1024)
            .case_insensitive(!sensitive)
            .build()
            .map_err(|_| "Expression invalide, non prise en charge ou trop complexe.")
    }

    pub fn compile(input: &str, regex: bool, sensitive: bool, ignore_new: bool) -> Result<Option<Self>, &'static str> {
        let entries = Self::entries(input, regex)?;
        if entries.is_empty() {
            return Ok(None);
        }
        let patterns = Self::build(&entries, regex, sensitive)?;
        if patterns.is_match("") {
            return Err(EMPTY_MATCH);
        }
        Ok(Some(Self { patterns, ignore_new }))
    }

    pub fn display<'a>(&self, account: u64, author: Option<u64>, created: bool, fields: impl Iterator<Item = &'a str>) -> Display {
        if account == 0 || author.is_none_or(|id| id == 0 || id == account) {
            return Display::Keep;
        }
        if fields.filter(|s| !s.is_empty() && s.len() <= FIELD_LIMIT).any(|s| self.patterns.is_match(s)) {
            if created && self.ignore_new { Display::Ignore } else { Display::Placeholder }
        } else {
            Display::Keep
        }
    }
}

pub struct Preview {
    patterns: RegexSet,
    entries: Vec<(String, Result<usize, &'static str>)>,
}

impl Preview {
    pub fn new(input: &str, regex: bool, sensitive: bool) -> Result<Self, &'static str> {
        let source = Rules::entries(input, regex)?;
        if source.is_empty() {
            return Err("Aucun motif configuré.");
        }
        let mut entries: Vec<_> = source.iter().enumerate()
            .map(|(index, &entry)| (entry.to_owned(), Ok(index))).collect();
        let patterns = match Rules::build(&source, regex, sensitive) {
            Ok(patterns) => patterns,
            Err(error) => {
                // Only the tester isolates bad entries. The live filter still rejects the entire list.
                let mut valid = Vec::new();
                for (&entry, (_, index)) in source.iter().zip(&mut entries) {
                    *index = Rules::build(&[entry], regex, sensitive).map(|_| {
                        valid.push(entry);
                        valid.len() - 1
                    });
                }
                if valid.len() == source.len() { return Err(error); }
                Rules::build(&valid, regex, sensitive)?
            }
        };
        let empty = patterns.matches("");
        for (_, index) in &mut entries {
            if index.is_ok_and(|i| empty.matched(i)) {
                *index = Err(EMPTY_MATCH);
            }
        }
        Ok(Self { patterns, entries })
    }

    pub fn results(&self, sample: &str) -> impl Iterator<Item = (&str, Result<bool, &'static str>)> {
        let hits = (sample.len() <= FIELD_LIMIT).then(|| self.patterns.matches(sample));
        self.entries.iter().map(move |(entry, index)| {
            let result = index.and_then(|i| hits.as_ref().map(|set| set.matched(i))
                .ok_or("Texte trop long (64 Kio maximum)."));
            (entry.as_str(), result)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Display::*;

    #[test]
    fn preview_reports_every_match_in_order_and_rechecks_edits() {
        let preview = Preview::new(r" ^a{2,4}$,foo[,;]bar,x\,y,foo[,;]bar ", true, false).unwrap();
        assert_eq!(preview.results("FOO,bar x,y").collect::<Vec<_>>(), [
            ("^a{2,4}$", Ok(false)), ("foo[,;]bar", Ok(true)), (r"x\,y", Ok(true)), ("foo[,;]bar", Ok(true)),
        ]);
        assert_eq!(preview.results("aa").map(|(_, hit)| hit).collect::<Vec<_>>(),
            [Ok(true), Ok(false), Ok(false), Ok(false)]);
        assert!(preview.results("").all(|(_, hit)| hit == Ok(false)));
    }

    #[test]
    fn preview_uses_the_same_literals_case_and_field_limit_as_the_filter() {
        let words = "Été, chat, C++,.*";
        for sensitive in [false, true] {
            let preview = Preview::new(words, false, sensitive).unwrap();
            let rules = Rules::compile(words, false, sensitive, true).unwrap().unwrap();
            for text in ["été", "Été", "chats", "C++", "abc", ".*", &format!("chat {}", "a".repeat(FIELD_LIMIT - 5))] {
                let any = preview.results(text).any(|(_, hit)| hit == Ok(true));
                assert_eq!(any, rules.display(1, Some(2), true, [text].into_iter()) == Ignore);
            }
            let long = format!("chat {}", "é".repeat(FIELD_LIMIT / 2));
            assert!(preview.results(&long).all(|(_, hit)| hit.is_err()));
            assert_eq!(rules.display(1, Some(2), true, [long.as_str()].into_iter()), Keep);
        }
    }

    #[test]
    fn preview_isolates_errors_without_activating_a_partial_filter() {
        let words = "oui,(?=secret),non,a*,oui";
        assert!(Rules::compile(words, true, true, false).is_err());
        let preview = Preview::new(words, true, true).unwrap();
        let rows = preview.results("oui").collect::<Vec<_>>();
        assert_eq!(rows[0], ("oui", Ok(true)));
        assert!(!rows[1].1.unwrap_err().contains("secret"));
        assert_eq!(rows[2], ("non", Ok(false)));
        assert_eq!(rows[3], ("a*", Err(EMPTY_MATCH)));
        assert_eq!(rows[4], ("oui", Ok(true)));
        let invalid = Preview::new("(\n[", true, false).unwrap();
        assert_eq!(invalid.results("x").filter(|(_, hit)| hit.is_err()).count(), 2);
    }

    #[test]
    fn preview_handles_no_configuration_and_rejects_oversized_lists() {
        assert_eq!(Preview::new(" ,\n", true, false).err(), Some("Aucun motif configuré."));
        for words in ["a".repeat(513), "a,".repeat(129), " ".repeat(8193)] {
            let error = Preview::new(&words, true, false).err();
            assert!(error.is_some());
            assert_eq!(error, Rules::compile(&words, true, false, false).err());
        }
    }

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
