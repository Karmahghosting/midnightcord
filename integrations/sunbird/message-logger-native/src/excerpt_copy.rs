/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

use crate::archive::MIN_SNOWFLAKE;
use crate::excerpt::Excerpts;
use crate::journal::{Entry, Kind};

const MAX_FILTER_COPY_BYTES: usize = 32 * 1024;

pub(crate) fn versions(entry: &Entry) -> [Option<&str>; 2] {
    let before = entry.before.as_deref();
    let after = entry.after.as_deref();
    match entry.kind {
        Kind::Followed => [None, after],
        Kind::Edited => [before, after],
        Kind::Deleted => [before, None],
    }
}

pub(crate) fn identifiers(entry: &Entry) -> Option<(u64, Option<u64>)> {
    (entry.message >= MIN_SNOWFLAKE).then_some((
        entry.message,
        (entry.author >= MIN_SNOWFLAKE).then_some(entry.author),
    ))
}

pub(crate) fn identifier_choices(entry: &Entry, channel: u64, guild: Option<u64>) -> Option<Vec<(&'static str, u64)>> {
    let (message, author) = identifiers(entry)?;
    if channel < MIN_SNOWFLAKE || guild.is_some_and(|id| id < MIN_SNOWFLAKE) { return None; }
    Some([
        ("Identifiant du message", Some(message)),
        ("Identifiant de l’auteur", author),
        ("Identifiant du salon", Some(channel)),
        ("Identifiant du serveur", guild),
    ].into_iter().filter_map(|(label, id)| id.map(|id| (label, id))).collect())
}

fn has_visible_text(mut text: &str) -> bool {
    const MASKS: [&str; 3] = ["[lien masqué]", "[spoiler masqué]", "[texte sensible masqué]"];
    loop {
        text = text.trim_start();
        if text.is_empty() { return false; }
        let Some(rest) = MASKS.into_iter().find_map(|mask| text.strip_prefix(mask)) else { return true; };
        text = rest;
    }
}

pub(crate) fn has_filter_excerpt(entry: &Entry) -> bool {
    entry.kind != Kind::Followed && identifiers(entry).is_some_and(|(_, author)| author.is_some())
        && versions(entry).into_iter().flatten().any(has_visible_text)
}

pub(crate) struct FilterCopy {
    pub(crate) text: String,
    pub(crate) copied: usize,
    pub(crate) eligible: usize,
    pub(crate) authors: BTreeSet<u64>,
}

pub(crate) fn prepare_filter_copy(rows: &[Entry], excerpts: &Excerpts) -> Option<FilterCopy> {
    let mut copy = FilterCopy { text: String::new(), copied: 0, eligible: 0, authors: BTreeSet::new() };
    let mut limited = false;
    for entry in rows.iter().filter(|entry| has_filter_excerpt(entry)) {
        let [before, after] = versions(entry).map(|version| version.filter(|&text| {
            has_visible_text(text) && excerpts.prepare(text).as_deref() == Some(text)
        }));
        if before.is_none() && after.is_none() { continue; }
        copy.eligible += 1;
        if limited { continue; }

        let row = if let (Kind::Deleted, Some(text)) = (entry.kind, before) {
            format!("Suppression\nDernier texte · {text}\n\n")
        } else {
            let mut row = "Modification\n".to_owned();
            if let Some(text) = before { row.push_str(&format!("Avant · {text}\n")); }
            if let Some(text) = after { row.push_str(&format!("Après · {text}\n")); }
            row.push('\n');
            row
        };
        if copy.text.len() + row.len() > MAX_FILTER_COPY_BYTES {
            limited = true;
            continue;
        }
        copy.text.push_str(&row);
        copy.copied += 1;
        copy.authors.insert(entry.author);
    }
    (copy.copied != 0).then_some(copy)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum CopyKind {
    Text,
    Identifiers,
}

impl CopyKind {
    pub(crate) const ALL: [Self; 2] = [Self::Text, Self::Identifiers];

    pub(crate) const fn title(self) -> &'static str {
        match self {
            Self::Text => "Copier le texte filtré",
            Self::Identifiers => "Copier un identifiant",
        }
    }

    fn available(self, entry: &Entry) -> bool {
        match self {
            Self::Text => versions(entry).iter().any(Option::is_some),
            Self::Identifiers => identifiers(entry).is_some(),
        }
    }
}

pub(crate) struct CopyPage {
    tags: [u32; CopyKind::ALL.len()],
    rows: Vec<Entry>,
}

impl CopyPage {
    pub(crate) fn new(tags: [u32; CopyKind::ALL.len()], visible: &[&Entry]) -> Self {
        Self { tags, rows: visible.iter().map(|&entry| entry.clone()).collect() }
    }

    pub(crate) fn action_at(&self, kind: CopyKind, index: usize) -> Option<u32> {
        let entry = self.rows.get(index)?;
        if !kind.available(entry) { return None; }
        self.tags[kind as usize].checked_add(u32::try_from(index).ok()?)
    }

    pub(crate) fn selection(&self, action: u32) -> Option<(CopyKind, &Entry)> {
        CopyKind::ALL.into_iter().find_map(|kind| {
            let index = usize::try_from(action.checked_sub(self.tags[kind as usize])?).ok()?;
            let entry = self.rows.get(index)?;
            kind.available(entry).then_some((kind, entry))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: Kind, before: Option<&str>, after: Option<&str>) -> Entry {
        Entry {
            message: 100_000_000_000_000_001,
            author: 100_000_000_000_000_002,
            at: 1_798_000_000_000,
            kind,
            before: before.map(str::to_owned),
            after: after.map(str::to_owned),
            has_link: None,
            ghost_mention: None,
            media: None,
        }
    }

    #[test]
    fn filtered_copy_skips_followed_redacted_or_unverified_rows_without_revealing_raw_values() {
        let excerpts = Excerpts::new().unwrap();
        let hidden = entry(Kind::Deleted, Some("[spoiler masqué] [lien masqué]"), None);
        let empty = entry(Kind::Deleted, None, None);
        let followed = entry(Kind::Followed, None, Some("Brouillon de suivi"));
        let unknown = Entry { author: 0, ..entry(Kind::Edited, Some("Auteur inconnu"), None) };
        let unsafe_row = entry(Kind::Edited, Some("Lien https://example.invalid/path"), Some("Nouvelle version sûre"));
        let safe = entry(Kind::Deleted, Some("Message [spoiler masqué] supprimé"), Some("Valeur hors suppression"));
        let copy = prepare_filter_copy(&[hidden.clone(), empty.clone(), followed, unknown, unsafe_row, safe], &excerpts).unwrap();
        assert_eq!((copy.copied, copy.eligible), (2, 2));
        assert_eq!(copy.text, "Modification\nAprès · Nouvelle version sûre\n\nSuppression\nDernier texte · Message [spoiler masqué] supprimé\n\n");
        assert_eq!(copy.authors, BTreeSet::from([100_000_000_000_000_002]));
        assert!(prepare_filter_copy(&[hidden, empty], &excerpts).is_none());
    }

    #[test]
    fn filtered_copy_counts_all_eligible_rows_and_caps_only_at_complete_unicode_entries() {
        let excerpts = Excerpts::new().unwrap();
        let text = "😀".repeat(220);
        let rows: Vec<_> = (0..48).map(|index| Entry {
            message: 100_000_000_000_000_001 + index,
            author: 200_000_000_000_000_005 + index,
            ..entry(Kind::Edited, Some(&text), Some(&text))
        }).collect();
        let copy = prepare_filter_copy(&rows, &excerpts).unwrap();
        assert_eq!(copy.eligible, rows.len());
        assert!(copy.copied < copy.eligible);
        assert!(copy.text.len() <= MAX_FILTER_COPY_BYTES);
        assert!(copy.text.ends_with("\n\n"));
        assert_eq!(copy.text.matches("Modification\n").count(), copy.copied);
        assert_eq!(copy.authors, rows[..copy.copied].iter().map(|row| row.author).collect());
    }

    #[test]
    fn only_displayed_edits_offer_two_versions() {
        let edited = entry(Kind::Edited, Some("Avant [lien masqué]"), Some("Après"));
        assert_eq!(versions(&edited), [Some("Avant [lien masqué]"), Some("Après")]);
        let removed = entry(Kind::Deleted, Some("Supprimé"), Some("Non affiché"));
        assert_eq!(versions(&removed), [Some("Supprimé"), None]);
        let followed = entry(Kind::Followed, Some("Non affiché"), Some("Suivi"));
        assert_eq!(versions(&followed), [None, Some("Suivi")]);
    }

    #[test]
    fn actions_keep_exact_visible_rows_and_reject_tags_from_an_older_page() {
        let first = entry(Kind::Edited, Some("Version 1"), Some("Version 2"));
        let second = entry(Kind::Edited, Some("Version 2"), Some("Version 3"));
        let empty = entry(Kind::Deleted, None, None);
        let page = CopyPage::new([32, 64], &[&first, &empty, &second]);
        assert_eq!(page.action_at(CopyKind::Text, 0), Some(32));
        assert_eq!(page.action_at(CopyKind::Text, 1), None);
        assert_eq!(page.action_at(CopyKind::Text, 2), Some(34));
        assert!(page.selection(32) == Some((CopyKind::Text, &first)));
        assert!(page.selection(33).is_none());
        assert!(page.selection(34) == Some((CopyKind::Text, &second)));
        assert!(page.selection(35).is_none());
        assert!(page.selection(65) == Some((CopyKind::Identifiers, &empty)));
        let next = CopyPage::new([96, 128], &[&second]);
        assert!(next.selection(34).is_none());
        assert!(next.selection(65).is_none());
    }

    #[test]
    fn a_redacted_row_can_copy_exact_identifiers_but_an_unverified_identifier_cannot() {
        let redacted = entry(Kind::Deleted, None, None);
        let anonymous = Entry { author: 0, ..redacted.clone() };
        let invalid = Entry { message: 0, ..redacted.clone() };
        let page = CopyPage::new([32, 64], &[&redacted, &anonymous, &invalid]);
        assert_eq!(page.action_at(CopyKind::Text, 0), None);
        assert_eq!(page.action_at(CopyKind::Identifiers, 0), Some(64));
        assert_eq!(CopyKind::Identifiers.title(), "Copier un identifiant");
        assert_eq!(identifiers(&redacted), Some((redacted.message, Some(redacted.author))));
        assert_eq!(identifiers(&anonymous), Some((anonymous.message, None)));
        assert_eq!(page.action_at(CopyKind::Identifiers, 1), Some(65));
        assert_eq!(page.action_at(CopyKind::Identifiers, 2), None);
        assert!(page.selection(66).is_none());
    }

    #[test]
    fn identifier_choices_use_only_the_verified_row_and_room() {
        let redacted = entry(Kind::Deleted, None, None);
        let channel = 300_000_000_000_000_001;
        let guild = 400_000_000_000_000_001;
        let server_choices = identifier_choices(&redacted, channel, Some(guild)).unwrap();
        assert_eq!(server_choices, [
            ("Identifiant du message", redacted.message),
            ("Identifiant de l’auteur", redacted.author),
            ("Identifiant du salon", channel),
            ("Identifiant du serveur", guild),
        ]);
        assert_eq!(server_choices.get(server_choices.len()), None);
        let private_choices = identifier_choices(&redacted, channel, None).unwrap();
        assert_eq!(private_choices, server_choices[..3]);
        assert_eq!(private_choices.get(private_choices.len()), None);
        let anonymous = Entry { author: 0, ..redacted.clone() };
        assert_eq!(identifier_choices(&anonymous, channel, None).unwrap(), [server_choices[0], server_choices[2]]);
        let invalid = Entry { message: 0, ..redacted.clone() };
        assert!(identifier_choices(&invalid, channel, Some(guild)).is_none());
        assert!(identifier_choices(&redacted, 0, Some(guild)).is_none());
        assert!(identifier_choices(&redacted, channel, Some(0)).is_none());
    }
}
