/* SPDX-License-Identifier: GPL-3.0-or-later */

const MAX_UNITS: usize = 4_000;
const MAX_RULES: usize = 128;
const MAX_BYTES: usize = 8_192;

pub(crate) struct Rules(Vec<String>);

#[derive(Clone, Copy)]
pub(crate) struct Source {
    pub owner: u64,
    pub channel: u64,
    pub guild: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) struct Incoming {
    pub id: Option<u64>,
    pub channel: Option<u64>,
    pub guild: Option<u64>,
    pub author: Option<u64>,
    pub kind: Option<u64>,
}

impl Source {
    pub fn accepts(self, row: Incoming) -> bool {
        self.owner != 0 && self.channel != 0 && self.guild != Some(0)
            && row.id.is_some_and(|id| id != 0)
            && row.author.is_some_and(|id| id != 0 && id != self.owner)
            && row.channel == Some(self.channel) && row.guild != Some(0)
            && self.guild.zip(row.guild).is_none_or(|(outer, inner)| outer == inner)
            && matches!(row.kind, Some(0 | 19))
    }
}

impl Rules {
    // Classic's triggers are literal, case-sensitive substrings. A line is
    // one phrase, so commas and regular-expression punctuation stay literal.
    pub fn parse(input: &str) -> Result<Option<Self>, &'static str> {
        if input.len() > MAX_BYTES {
            return Err("La liste dépasse 8 Kio.");
        }
        let mut words = Vec::new();
        for word in input.lines().map(str::trim).filter(|word| !word.is_empty()) {
            if words.len() >= MAX_RULES || word.len() > 512 || word.chars().any(char::is_control) {
                return Err("Utilise au plus 128 expressions de 512 octets, sans caractère de contrôle.");
            }
            words.push(word.to_owned());
        }
        words.sort_unstable();
        words.dedup();
        Ok((!words.is_empty()).then_some(Self(words)))
    }

    pub fn conceal(&self, text: &str) -> Option<String> {
        if text.is_empty() || text.len() > MAX_UNITS * 3 || text.encode_utf16().count() > MAX_UNITS - 4
            || text.contains(['|', '\x60', '\\', '<', '>', '@']) || text.contains("://")
            || text.chars().any(|c| matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                || c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            || !self.0.iter().any(|word| text.contains(word))
        {
            return None;
        }
        // Never change a link, its preview, or the boundaries of a markdown block.
        let lower = text.to_ascii_lowercase();
        if ["www.", "discord.gg/", "discord.com/", "](", "] ("].iter().any(|s| lower.contains(s)) {
            return None;
        }
        let mut result = String::with_capacity(text.len() + 4);
        for line in text.split_inclusive('\n') {
            let body = line.trim();
            if body.is_empty() {
                result.push_str(line);
                continue;
            }
            if ["# ", "## ", "### ", "-# ", "- ", "+ ", "* "].iter().any(|s| body.starts_with(s))
                || body.trim_start_matches(|c: char| c.is_ascii_digit()).starts_with(". ")
                || body.contains('\r')
            {
                return None;
            }
            // Native spoilers are inline. Preserve whitespace and CRLF exactly,
            // and keep every non-empty line of a matching message concealed.
            let start = line.len() - line.trim_start().len();
            result.push_str(&line[..start]);
            result.push_str("||");
            result.push_str(body);
            result.push_str("||");
            result.push_str(&line[start + body.len()..]);
        }
        (result.len() > text.len() && result.encode_utf16().count() <= MAX_UNITS).then_some(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(input: &str) -> Rules {
        Rules::parse(input).unwrap().unwrap()
    }

    #[test]
    fn classic_matches_literal_case_sensitive_substrings_without_regex_or_word_boundaries() {
        let list = rules("\r\n  chat \r\n C++\n[a.b]\nfin, surprise\nchat\n");
        assert_eq!(list.0.len(), 4);
        for text in ["achat", "du C++", "littéral [a.b]", "une fin, surprise !"] {
            assert_eq!(list.conceal(text), Some(format!("||{text}||")));
        }
        for text in ["Chat", "C", "axb", "une fin", "surprise", "", "\n"] {
            assert_eq!(list.conceal(text), None);
        }
    }

    #[test]
    fn preserves_unicode_blank_lines_whitespace_and_line_endings_without_double_wrapping() {
        let list = rules("été");
        let text = " \tété 🌅  \r\n \r\n   le dénouement\n";
        let result = list.conceal(text).unwrap();
        assert_eq!(result, " \t||été 🌅||  \r\n \r\n   ||le dénouement||\n");
        assert_eq!(result.replace("||", ""), text);
        assert_eq!(list.conceal(&result), None);
        assert_eq!(list.conceal("ÉTÉ"), None);
    }

    #[test]
    fn skips_preexisting_spoilers_code_mentions_and_ambiguous_rendering_in_the_entire_message() {
        let list = rules("fin");
        for text in [
            "fin ||ailleurs||", "||fin||", "||fin", "fin|", "fin\\", "fin \x60code\x60",
            "\x60\x60\x60rs\nfin\n\x60\x60\x60", "fin <@123>", "fin <@&45>", "fin @everyone", "fin @here",
            "fin <#123>", "fin <:x:123>", "fin <t:42>", "fin https://example.test/",
            "fin WWW.example.test", "fin DISCORD.GG/abc", "[fin](url)", "fin\n# Titre",
            "fin\n- liste", "fin\n2. liste", "> fin", "fin\rtexte", "fin\u{202e}texte", "fin\0",
        ] {
            assert_eq!(list.conceal(text), None, "{text:?}");
        }
    }

    #[test]
    fn never_truncates_or_partially_conceals_overlong_text() {
        let list = rules("x");
        assert!(list.conceal(&"x".repeat(3996)).is_some());
        assert!(list.conceal(&"x".repeat(3997)).is_none());
        assert!(list.conceal(&format!("x{}", "😀".repeat(1998))).is_none());
        assert!(list.conceal(&"x\n".repeat(700)).is_none());
        assert!(list.conceal(&"x".repeat(12001)).is_none());
    }

    #[test]
    fn rejects_invalid_rules_without_repeating_sensitive_words_and_disables_empty_lists() {
        assert!(Rules::parse("  \r\n \t").unwrap().is_none());
        assert!(Rules::parse(&"test\n".repeat(128)).is_ok());
        for input in ["secret\u{1f}".to_string(), "secret".repeat(86), "secret\n".repeat(129), "secret".repeat(1400)] {
            let error = Rules::parse(&input).err().unwrap();
            assert!(!error.contains("secret"));
        }
    }

    #[test]
    fn requires_a_complete_incoming_message_for_the_right_account_channel_and_guild() {
        let source = Source { owner: 10, channel: 20, guild: Some(30) };
        let row = Incoming { id: Some(40), author: Some(50), channel: Some(20), guild: Some(30), kind: Some(0) };
        assert!(source.accepts(row));
        assert!(source.accepts(Incoming { guild: None, kind: Some(19), ..row }));
        assert!(!Source { owner: 0, ..source }.accepts(row));
        assert!(!Source { channel: 0, ..source }.accepts(row));
        for unsafe_row in [
            Incoming { id: None, ..row }, Incoming { id: Some(0), ..row },
            Incoming { author: None, ..row }, Incoming { author: Some(0), ..row },
            Incoming { author: Some(10), ..row }, Incoming { channel: None, ..row },
            Incoming { channel: Some(21), ..row }, Incoming { guild: Some(31), ..row },
            Incoming { kind: None, ..row }, Incoming { kind: Some(7), ..row },
        ] {
            assert!(!source.accepts(unsafe_row));
        }
    }
}
