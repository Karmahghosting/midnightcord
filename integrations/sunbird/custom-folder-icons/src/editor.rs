/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet};

use crate::folder_icons::{Icons, MAX_ICONS, numeric_id, png_on_discord};

pub(crate) const MAX_OVERRIDES: usize = 2 * MAX_ICONS;
pub(crate) const MAX_STORAGE_BYTES: usize = 16 * 1024;
pub(crate) const ROOT: u32 = 0;
pub(crate) const ADD: u32 = 1;
pub(crate) const FOLDER_ID: u32 = 2;
pub(crate) const IMAGE_URL: u32 = 3;
pub(crate) const SAVE: u32 = 4;
pub(crate) const REMOVE: u32 = 5;
pub(crate) const RESET: u32 = 6;
pub(crate) const BACK: u32 = 7;
pub(crate) const FIRST_ROW: u32 = 8;
const TAG_COUNT: u32 = 128;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct ViewScope {
    pub(crate) account: u64,
    pub(crate) base: u32,
}

impl ViewScope {
    pub(crate) fn next(account: u64, previous: u32) -> Option<Self> {
        if account == 0 { return None }
        let base = previous.checked_add(TAG_COUNT)?;
        base.checked_add(TAG_COUNT - 1)?;
        Some(Self { account, base })
    }

    pub(crate) fn relative(self, account: Option<u64>, tag: u32) -> Option<u32> {
        if account != Some(self.account) { return None }
        tag.checked_sub(self.base).filter(|relative| *relative < TAG_COUNT)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Overrides(BTreeMap<u64, Option<String>>);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Edit<'a> {
    Set(u64, &'a str),
    Remove(u64),
    Reset(u64),
}

impl Overrides {
    pub(crate) fn from_pairs(rows: impl IntoIterator<Item = (u64, Option<String>)>) -> Option<Self> {
        let mut edits = Self::default();
        for (id, icon) in rows {
            if id == 0 || edits.0.len() >= MAX_OVERRIDES
                || icon.as_deref().is_some_and(|url| !png_on_discord(url))
                || edits.0.insert(id, icon).is_some()
            {
                return None;
            }
        }
        let length = edits.to_storage().len();
        (length <= MAX_STORAGE_BYTES).then_some(edits)
    }

    pub(crate) fn with_edit(&self, edit: Edit<'_>) -> Option<Self> {
        let mut edits = self.0.clone();
        match edit {
            Edit::Set(id, url) => { edits.insert(id, Some(url.to_owned())); }
            Edit::Remove(id) if id != 0 => { edits.insert(id, None); }
            Edit::Remove(_) => return None,
            Edit::Reset(id) => { edits.remove(&id); }
        }
        Self::from_pairs(edits)
    }

    pub(crate) fn contains(&self, id: u64) -> bool { self.0.contains_key(&id) }

    pub(crate) fn effective(&self, base: &Icons) -> Option<Icons> {
        let mut resolved = base.clone();
        for (&id, url) in &self.0 {
            if let Some(url) = url {
                resolved.insert(id, url.clone());
            } else {
                resolved.remove(&id);
            }
        }
        (resolved.len() <= MAX_ICONS).then_some(resolved)
    }

    pub(crate) fn ids(&self, base: &Icons) -> Vec<u64> {
        base.keys().chain(self.0.keys()).copied().collect::<BTreeSet<_>>().into_iter().collect()
    }

    pub(crate) fn to_storage(&self) -> String {
        use std::fmt::Write as _;
        let mut storage = String::from("{\"version\":1,\"icons\":{");
        for (index, (id, icon)) in self.0.iter().enumerate() {
            if index != 0 { storage.push(','); }
            let _ = write!(storage, "\"{id}\":");
            if let Some(url) = icon {
                // A validated CDN path and query contain neither a quote nor a JSON escape character.
                storage.push('"');
                storage.push_str(url);
                storage.push('"');
            } else {
                storage.push_str("null");
            }
        }
        storage.push_str("}}");
        storage
    }
}

pub(crate) fn read_editor_values<'a>(id: &str, url: &'a str) -> Option<(u64, &'a str)> {
    let id = numeric_id(id.trim())?;
    let url = url.trim();
    png_on_discord(url).then_some((id, url))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: &str = "https://cdn.discordapp.com/emojis/123.png";
    const SECOND: &str = "https://cdn.discordapp.com/emojis/456.png?size=128";

    #[test]
    fn applies_account_overrides_without_discarding_legacy_settings() {
        let base = Icons::from([(42, FIRST.to_owned()), (99, SECOND.to_owned())]);
        let edits = Overrides::default().with_edit(Edit::Set(42, SECOND)).unwrap()
            .with_edit(Edit::Remove(99)).unwrap().with_edit(Edit::Set(56, FIRST)).unwrap();
        assert_eq!(edits.effective(&base).unwrap(), Icons::from([(42, SECOND.to_owned()), (56, FIRST.to_owned())]));
        assert_eq!(edits.ids(&base), [42, 56, 99]);
        assert!(edits.contains(42) && edits.contains(99) && !edits.contains(100));
        assert_eq!(edits.with_edit(Edit::Reset(99)).unwrap().effective(&base).unwrap()[&99], SECOND);
        assert!(edits.to_storage().ends_with("\"99\":null}}"));
    }

    #[test]
    fn rejects_invalid_oversized_and_duplicate_records() {
        assert!(Overrides::from_pairs([(42, Some(FIRST.to_owned())), (42, None)]).is_none());
        assert!(Overrides::from_pairs([(0, None)]).is_none());
        assert!(Overrides::from_pairs((1..=65).map(|id| (id, None))).is_none());
        let bound = Icons::from_iter((1..=32).map(|id| (id, FIRST.to_owned())));
        assert!(Overrides::default().with_edit(Edit::Set(33, SECOND)).unwrap().effective(&bound).is_none());
        assert!(Overrides::default().with_edit(Edit::Set(42, "https://evil.example/123.png")).is_none());
        assert!(Overrides::default().with_edit(Edit::Remove(0)).is_none());
        assert_eq!(read_editor_values("042", SECOND), Some((42, SECOND)));
        assert!(read_editor_values("42\n43", SECOND).is_none());
    }

    #[test]
    fn old_widgets_and_foreign_accounts_do_not_address_the_active_editor() {
        let first = ViewScope::next(20, 0).unwrap();
        let second = ViewScope::next(20, first.base).unwrap();
        assert_eq!(first.relative(Some(20), first.base + ROOT), Some(ROOT));
        assert_eq!(first.relative(Some(20), first.base + ADD), Some(ADD));
        assert_eq!(first.relative(Some(20), first.base + FOLDER_ID), Some(FOLDER_ID));
        assert_eq!(first.relative(Some(20), first.base + IMAGE_URL), Some(IMAGE_URL));
        assert_eq!(first.relative(Some(20), first.base + BACK), Some(BACK));
        assert_eq!(first.relative(Some(20), FIRST_ROW + first.base + 95), Some(FIRST_ROW + 95));
        assert_eq!(first.relative(Some(21), first.base + SAVE), None);
        assert_eq!(second.relative(Some(20), first.base + REMOVE), None);
        assert_eq!(first.relative(None, first.base + RESET), None);
    }
}
