/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

pub struct Rules {
    blocked: BTreeSet<u64>,
    details: bool,
}

pub struct Sticker {
    pub id: u64,
    pub json: String,
}

pub struct Edit {
    pub lists: [Option<String>; 2],
    pub content: Option<String>,
}

pub fn account(current: Option<u64>, foreground: Option<u64>) -> Option<u64> {
    current.filter(|&id| id != 0 && Some(id) == foreground)
}

pub fn incoming(owner: u64, author: Option<u64>, channel: u64, actual: Option<u64>) -> bool {
    owner != 0 && channel != 0 && actual == Some(channel)
        && author.is_some_and(|id| id != 0 && id != owner)
}

pub fn sticker_id(text: &str) -> Option<u64> {
    if text.len() > 20 || text.starts_with('0') || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

impl Rules {
    pub fn parse(input: &str, details: bool) -> Result<Option<Self>, &'static str> {
        if input.len() > 8192 {
            return Err("La liste des stickers dépasse 8 Kio.");
        }
        let mut blocked = BTreeSet::new();
        // Classic can leave a leading comma when adding the first sticker.
        for value in input.split([',', '\n']).map(str::trim).filter(|s| !s.is_empty()) {
            blocked.insert(sticker_id(value).ok_or("Identifiant de sticker invalide.")?);
        }
        Ok((!blocked.is_empty()).then_some(Self { blocked, details }))
    }

    pub fn filter(
        &self,
        lists: [Vec<Sticker>; 2],
        text: Option<&str>,
        media: bool,
    ) -> Option<Edit> {
        let mut hidden = BTreeSet::new();
        let mut remaining = false;
        let lists = lists.map(|items| {
            let count = items.len();
            let mut kept = Vec::new();
            for item in items {
                if self.blocked.contains(&item.id) {
                    hidden.insert(item.id);
                } else {
                    remaining = true;
                    kept.push(item.json);
                }
            }
            (count != kept.len()).then(|| format!("[{}]", kept.join(",")))
        });
        if hidden.is_empty() {
            return None;
        }
        // A partial MESSAGE_UPDATE can omit content. Do not overwrite cached text.
        let content = text.and_then(|original| {
            let empty = original.trim().is_empty();
            if !self.details {
                return (empty && !remaining && !media).then(|| "[Sticker masqué]".to_owned());
            }
            let ids = hidden.iter().map(u64::to_string).collect::<Vec<_>>().join(", ");
            let notice = format!("[Sticker masqué · {ids}]");
            Some(if empty { notice } else { format!("{original}\n{notice}") })
        });
        Some(Edit { lists, content })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(details: bool) -> Rules {
        Rules::parse(", 42, 42, 100\r\n101", details).unwrap().unwrap()
    }

    fn item(id: u64) -> Sticker {
        Sticker { id, json: format!(r#"{{"id":"{id}","extra":true}}"#) }
    }

    #[test]
    fn classic_empty_duplicate_and_invalid_ids() {
        assert!(Rules::parse(" , \n, ", true).unwrap().is_none());
        assert_eq!(rules(true).blocked, BTreeSet::from([42, 100, 101]));
        for invalid in ["0", "012", "+42", "1.5", "42x", "42, ?", "18446744073709551616"] {
            assert!(Rules::parse(invalid, false).is_err());
        }
        assert!(Rules::parse(&",".repeat(8193), false).is_err());
    }

    #[test]
    fn only_a_known_foreground_and_incoming_channel_match() {
        assert_eq!(account(Some(1), Some(1)), Some(1));
        for pair in [(None, None), (Some(0), Some(0)), (Some(1), None), (None, Some(1)), (Some(2), Some(1))] {
            assert_eq!(account(pair.0, pair.1), None);
        }
        assert!(incoming(1, Some(2), 5, Some(5)));
        for author in [None, Some(0), Some(1)] {
            assert!(!incoming(1, author, 5, Some(5)));
        }
        for channel in [None, Some(0), Some(6)] {
            assert!(!incoming(1, Some(2), 5, channel));
        }
    }

    #[test]
    fn exact_match_preserves_order_metadata_and_other_fields() {
        let rules = rules(false);
        assert!(rules.filter([vec![item(420)], vec![]], Some(""), false).is_none());
        let edit = rules.filter(
            [vec![item(420), item(42), item(41)], vec![item(41)]],
            Some("déjà écrit"), false,
        ).unwrap();
        assert_eq!(edit.lists[0].as_deref(), Some(r#"[{"id":"420","extra":true},{"id":"41","extra":true}]"#));
        assert_eq!(edit.lists[1], None);
        assert_eq!(edit.content, None);
    }

    #[test]
    fn placeholder_only_if_nothing_else_would_show() {
        let filter = |text, media| rules(false).filter([vec![], vec![item(42)]], text, media).unwrap();
        let empty = filter(Some("  "), false);
        assert_eq!(empty.lists, [None, Some("[]".to_owned())]);
        assert_eq!(empty.content.as_deref(), Some("[Sticker masqué]"));
        assert!(filter(Some("texte"), false).content.is_none());
        assert!(filter(Some(""), true).content.is_none());
        assert!(rules(false).filter([vec![item(42), item(8)], vec![]], Some(""), false).unwrap().content.is_none());
    }

    #[test]
    fn details_deduplicate_both_representations_and_do_not_replace_partial_edits() {
        let edit = rules(true).filter(
            [vec![item(42)], vec![item(42), item(101)]], Some("texte!"), false,
        ).unwrap();
        assert_eq!(edit.content.as_deref(), Some("texte!\n[Sticker masqué · 42, 101]"));
        assert_eq!(edit.lists, [Some("[]".into()), Some("[]".into())]);
        let partial = rules(true).filter([vec![item(42)], vec![]], None, false).unwrap();
        assert_eq!(partial.content, None);
        assert_eq!(partial.lists[0].as_deref(), Some("[]"));
    }
}
