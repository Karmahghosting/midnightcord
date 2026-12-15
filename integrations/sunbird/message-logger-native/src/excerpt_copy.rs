/* SPDX-License-Identifier: GPL-3.0-or-later */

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

pub(crate) struct CopyPage {
    tag: u32,
    rows: Vec<Option<Entry>>,
}

impl CopyPage {
    pub(crate) fn new(tag: u32, visible: &[&Entry]) -> Option<Self> {
        let rows: Vec<_> = visible.iter().map(|&entry| {
            versions(entry).iter().any(Option::is_some).then(|| entry.clone())
        }).collect();
        rows.iter().any(Option::is_some).then_some(Self { tag, rows })
    }

    pub(crate) fn action_at(&self, index: usize) -> Option<u32> {
        self.rows.get(index)?.as_ref()?;
        self.tag.checked_add(u32::try_from(index).ok()?)
    }

    pub(crate) fn selection(&self, action: u32) -> Option<&Entry> {
        self.rows.get(usize::try_from(action.checked_sub(self.tag)?).ok()?)?.as_ref()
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
        let page = CopyPage::new(32, &[&first, &empty, &second]).unwrap();
        assert_eq!(page.action_at(0), Some(32));
        assert_eq!(page.action_at(1), None);
        assert_eq!(page.action_at(2), Some(34));
        assert!(page.selection(32) == Some(&first));
        assert!(page.selection(33).is_none());
        assert!(page.selection(34) == Some(&second));
        assert!(page.selection(35).is_none());
        let next = CopyPage::new(64, &[&second]).unwrap();
        assert!(next.selection(34).is_none());
        assert!(CopyPage::new(96, &[&empty]).is_none());
    }
}
