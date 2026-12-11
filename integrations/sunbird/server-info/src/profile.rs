/*
 * Midnightcord port of Vencord ServerInfo by Ven, Nuckyz and Z1xus.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

pub(crate) fn label(value: &str, max_chars: usize) -> Option<String> {
    let value: String = value
        .trim()
        .chars()
        .filter(|&ch| !ch.is_control() && !matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .take(max_chars)
        .collect();
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

pub(crate) fn snowflake(value: &str) -> Option<u64> {
    let id: u64 = value.parse().ok()?;
    (id != 0 && id.to_string() == value).then_some(id)
}

pub(crate) fn verification(level: i64) -> Option<&'static str> {
    match level {
        0 => Some("Aucune"),
        1 => Some("Faible"),
        2 => Some("Moyenne"),
        3 => Some("Élevée"),
        4 => Some("Très élevée"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricts_text_without_splitting_unicode() {
        assert_eq!(label(" café ✨ ", 5).as_deref(), Some("café"));
        assert_eq!(label("a\u{202e}b\u{0}c✨x", 4).as_deref(), Some("abc✨"));
        assert_eq!(label(" \u{2069} ", 10), None);
    }

    #[test]
    fn rejects_bad_ids_and_unknown_verification_levels() {
        assert_eq!(snowflake("100000000000000001"), Some(100000000000000001));
        for value in ["0", "+42", " 42", "042", "18446744073709551616"] {
            assert_eq!(snowflake(value), None);
        }
        assert_eq!(verification(3), Some("Élevée"));
        assert_eq!(verification(5), None);
    }
}
