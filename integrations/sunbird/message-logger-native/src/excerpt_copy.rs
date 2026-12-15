/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::archive::MIN_SNOWFLAKE;
use crate::journal::{Entry, Kind};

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
}
