/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::{message_menu_scope::Selection, rules::{Rules, sticker_id}};

const MAX_RECENT: usize = 256;
const MAX_CHOICES: usize = 1024;
pub const MAX_STICKERS: usize = 3;

// The SDK exposes settings as read-only. Keep just the account's exceptions to
// the shared manual list, never a copy of that list or of the messages.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Changes(BTreeMap<u64, bool>);

impl Changes {
    pub fn read(owner: u64, raw: Option<&str>) -> Option<Self> {
        if owner == 0 { return None; }
        let mut changes = Self::default();
        let Some(raw) = raw else { return Some(changes); };
        if raw.len() > 24 * 1024 { return None; }
        let (account, entries) = raw.strip_prefix('"')?.strip_suffix('"')?.split_once(':')?;
        if sticker_id(account)? != owner { return None; }
        if !entries.is_empty() {
            for item in entries.split(',') {
                let hide = match item.as_bytes().first()? {
                    b'+' => true,
                    b'-' => false,
                    _ => return None,
                };
                if changes.0.len() >= MAX_CHOICES || changes.0.insert(sticker_id(&item[1..])?, hide).is_some() {
                    return None;
                }
            }
        }
        Some(changes)
    }

    pub fn encode(&self, owner: u64) -> String {
        // A JSON string whose alphabet is restricted to integers and separators.
        let entries = self.0.iter().map(|(id, hide)| {
            format!("{}{id}", if *hide { '+' } else { '-' })
        }).collect::<Vec<_>>().join(",");
        format!(r#""{owner}:{entries}""#)
    }

    pub fn effective(&self, base: &Rules) -> Rules {
        let mut rules = base.clone();
        for (&id, &hide) in &self.0 {
            if hide { rules.blocked.insert(id); } else { rules.blocked.remove(&id); }
        }
        rules
    }

    pub fn change(&mut self, base: &Rules, id: u64, hide: bool) -> bool {
        if id == 0 { return false; }
        if base.blocked.contains(&id) == hide {
            self.0.remove(&id);
        } else {
            if self.0.len() >= MAX_CHOICES && !self.0.contains_key(&id) { return false; }
            self.0.insert(id, hide);
        }
        true
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Item {
    id: u64,
    format: u64,
    name: String,
}

impl Item {
    pub fn new(id: u64, format: u64, name: &str) -> Option<Self> {
        if id < 10_000_000_000_000_000 || !matches!(format, 1..=4) { return None; }
        let clean: String = name.chars().filter(|ch| !ch.is_control() && !matches!(*ch,
            '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
        )).take(48).collect();
        Some(Self { id, format, name: clean.trim().to_owned() })
    }

    pub fn label(&self) -> String {
        let name = if self.name.is_empty() { "Sticker" } else { &self.name };
        format!("{name} · {}", self.id)
    }
}

pub fn reconcile(primary: Vec<Item>, legacy: Vec<Item>) -> Option<Vec<Item>> {
    for list in [&primary, &legacy] {
        if list.len() > MAX_STICKERS || list.iter().enumerate().any(|(i, item)| {
            list[..i].iter().any(|previous| previous.id == item.id)
        }) { return None; }
    }
    if primary.is_empty() { return Some(legacy); }
    if !legacy.is_empty() && (primary.len() != legacy.len() || primary.iter().any(|item| {
        !legacy.iter().any(|other| other.id == item.id && other.format == item.format)
    })) { return None; }
    Some(primary)
}

// The rewritten row no longer carries the sticker that was removed. Match
// only a message we actually filtered in this session, never its text.
struct Row {
    channel: u64,
    message: u64,
    author: u64,
    remaining: BTreeSet<u64>,
    hidden: Vec<u64>,
}

#[derive(Default)]
pub struct Recent(VecDeque<Row>);

impl Recent {
    pub fn is_empty(&self) -> bool { self.0.is_empty() }

    pub fn forget(&mut self, channel: u64, message: u64) {
        self.0.retain(|row| row.channel != channel || row.message != message);
    }

    pub fn remember(&mut self, channel: u64, message: u64, author: u64, items: &[Item], rules: &Rules) {
        self.forget(channel, message);
        let hidden: Vec<_> = items.iter()
            .filter(|s| s.format != 3 && rules.blocked.contains(&s.id)).map(|s| s.id).collect();
        if hidden.is_empty() { return; }
        let remaining = items.iter().map(|s| s.id).filter(|id| !rules.blocked.contains(id)).collect();
        if self.0.len() >= MAX_RECENT { self.0.pop_front(); }
        self.0.push_back(Row { channel, message, author, remaining, hidden });
    }

    pub fn offer(&self, scope: Selection, author: u64, items: Vec<Item>, rules: &Rules) -> Option<Offer> {
        if author == 0 || author == scope.account { return None; }
        let mut hide = Vec::new();
        let mut show = Vec::new();
        let visible: BTreeSet<_> = items.iter().map(|s| s.id).collect();
        // Lottie stickers have no contextual action in Classic.
        for item in items.into_iter().filter(|s| s.format != 3) {
            if rules.blocked.contains(&item.id) { show.push(item); } else { hide.push(item); }
        }
        if let Some(row) = self.0.iter().find(|row| {
            row.channel == scope.channel && row.message == scope.message
                && row.author == author && row.remaining == visible
        }) {
            for &id in &row.hidden {
                if rules.blocked.contains(&id) {
                    show.push(Item { id, format: 0, name: String::new() });
                }
            }
        }
        (!hide.is_empty() || !show.is_empty()).then_some(Offer { scope, author, hide, show })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    pub scope: Selection,
    author: u64,
    hide: Vec<Item>,
    show: Vec<Item>,
}

impl Offer {
    pub fn items(&self, hide: bool) -> &[Item] {
        if hide { &self.hide } else { &self.show }
    }

    pub fn confirm(&self, current: Option<&Self>, hide: bool, index: usize) -> Option<u64> {
        if current != Some(self) { return None; }
        Some(self.items(hide).get(index)?.id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: u64 = 123456789012345678;

    fn item(n: u64, format: u64) -> Item {
        Item::new(ID + n, format, " \u{202e}Salut\n ").unwrap()
    }

    fn scope(message: u64) -> Selection {
        Selection::new(Some(1), Some(2), Some(3), Some(2), Some(3), Some(message)).unwrap()
    }

    fn common() -> Rules {
        Rules::parse(&ID.to_string(), true).unwrap()
    }

    #[test]
    fn local_choices_override_shared_ids_and_roundtrip_without_rewriting_the_manual_list() {
        let base = common();
        let mut changes = Changes::read(1, None).unwrap();
        assert!(changes.change(&base, ID, false));
        assert!(changes.change(&base, ID + 1, true));
        let raw = changes.encode(1);
        assert!(Changes::read(2, Some(&raw)).is_none());
        let mut restored = Changes::read(1, Some(&raw)).unwrap();
        assert_eq!(restored, changes);
        assert_eq!(restored.effective(&base).blocked, BTreeSet::from([ID + 1]));
        assert_eq!(base.blocked, BTreeSet::from([ID]));
        assert!(restored.change(&base, ID, true));
        assert!(restored.change(&base, ID + 1, false));
        assert_eq!(restored, Changes::default());
        assert_eq!(Changes::read(1, Some(&restored.encode(1))), Some(restored));
    }

    #[test]
    fn empty_manual_list_preserves_details_for_stickers_blocked_from_the_menu() {
        let base = Rules::parse("", true).unwrap();
        let mut changes = Changes::default();
        assert!(changes.change(&base, ID, true));
        let sticker = crate::rules::Sticker { id: ID, json: String::new() };
        let edit = changes.effective(&base).filter([vec![sticker], vec![]], Some("texte"), false).unwrap();
        assert_eq!(edit.content, Some(format!("texte\n[Sticker masqué · {ID}]")));
    }

    #[test]
    fn corrupt_oversized_and_duplicate_storage_is_not_replaced() {
        assert!(Changes::read(0, None).is_none());
        for raw in ["{}", "1:+2", r#""01:+2""#, r#""1:+0""#, r#""1:+2,-2""#, r#""1:42""#,
            r#""1:+2,""#, r#""1:-18446744073709551616""#, r#""1:😿""#, &"x".repeat(24577)] {
            assert!(Changes::read(1, Some(raw)).is_none());
        }
        let base = Rules::default();
        let mut changes = Changes::default();
        for n in 0..MAX_CHOICES { assert!(changes.change(&base, ID + n as u64, true)); }
        assert!(!changes.change(&base, ID - 1, true));
        assert_eq!(Changes::read(1, Some(&changes.encode(1))), Some(changes.clone()));
        assert!(changes.change(&base, ID, false));
        assert!(changes.change(&base, ID - 1, true));
    }

    #[test]
    fn mixed_message_offers_both_actions_and_rechecks_full_choice_after_dialog() {
        let recent = Recent::default();
        let base = common();
        let items = vec![item(1, 1), item(0, 4), item(2, 2)];
        let shown = recent.offer(scope(4), 5, items.clone(), &base).unwrap();
        assert_eq!(shown.items(true).len(), 2);
        assert_eq!(shown.items(false).len(), 1);
        assert_eq!(shown.items(true)[1].label(), format!("Salut · {}", ID + 2));
        assert_eq!(shown.confirm(Some(&shown), true, 1), Some(ID + 2));
        assert_eq!(shown.confirm(Some(&shown), false, 0), Some(ID));
        assert_eq!(shown.confirm(Some(&shown), true, 2), None);
        let mut changed = items.clone();
        changed.reverse();
        for current in [
            recent.offer(scope(4), 5, changed, &base),
            recent.offer(scope(4), 6, items.clone(), &base),
            recent.offer(scope(5), 5, items.clone(), &base),
            recent.offer(Selection { account: 2, ..scope(4) }, 5, items.clone(), &base),
            recent.offer(Selection { channel: 6, ..scope(4) }, 5, items.clone(), &base),
            recent.offer(Selection { guild: None, ..scope(4) }, 5, items.clone(), &base),
            recent.offer(scope(4), 5, items.clone(), &Rules::default()),
            None,
        ] {
            assert_eq!(shown.confirm(current.as_ref(), true, 0), None);
        }
    }

    #[test]
    fn hidden_sticker_can_only_be_recovered_from_the_matching_filtered_row() {
        let mut recent = Recent::default();
        let base = common();
        recent.remember(2, 4, 5, &[item(0, 4), item(1, 1)], &base);
        let remaining = vec![item(1, 1)];
        let mixed = recent.offer(scope(4), 5, remaining.clone(), &base).unwrap();
        assert_eq!(mixed.confirm(Some(&mixed), false, 0), Some(ID));
        assert_eq!(mixed.confirm(Some(&mixed), true, 0), Some(ID + 1));
        assert!(recent.offer(scope(4), 5, vec![], &base).is_none());
        assert!(recent.offer(scope(4), 6, remaining.clone(), &base).unwrap().items(false).is_empty());
        assert!(recent.offer(scope(4), 5, vec![item(2, 1)], &base).unwrap().items(false).is_empty());
        recent.remember(2, 4, 5, &[item(0, 4)], &base);
        let bare = recent.offer(scope(4), 5, vec![], &base).unwrap();
        assert_eq!(bare.confirm(Some(&bare), false, 0), Some(ID));
        assert!(recent.offer(scope(4), 5, vec![], &Rules::default()).is_none());
        assert!(recent.offer(scope(4), 5, vec![], &base).unwrap().items(true).is_empty());
        recent.forget(2, 4);
        assert!(recent.is_empty());
        assert!(recent.offer(scope(4), 5, vec![], &base).is_none());
    }

    #[test]
    fn recent_rows_are_bounded_and_do_not_create_actions_for_unrelated_messages() {
        let mut recent = Recent::default();
        let base = common();
        for n in 1..=MAX_RECENT as u64 + 1 {
            recent.remember(2, n, 5, &[item(0, 4)], &base);
        }
        assert!(recent.offer(scope(1), 5, vec![], &base).is_none());
        assert!(recent.offer(scope(2), 5, vec![], &base).is_some());
        assert!(recent.offer(Selection { channel: 4, ..scope(2) }, 5, vec![], &base).is_none());
        assert!(recent.offer(scope(2), 1, vec![item(0, 4)], &base).is_none());
        assert!(recent.offer(scope(2), 0, vec![item(0, 4)], &base).is_none());
    }

    #[test]
    fn menu_rejects_lottie_unknown_format_duplicate_or_conflicting_lists() {
        let mut recent = Recent::default();
        let base = common();
        recent.remember(2, 4, 5, &[item(0, 3)], &base);
        assert!(recent.offer(scope(4), 5, vec![], &base).is_none());
        assert!(recent.offer(scope(4), 5, vec![item(0, 3)], &base).is_none());
        assert!(Item::new(ID, 5, "inconnu").is_none());
        assert!(Item::new(0, 1, "id").is_none());
        assert!(reconcile(vec![item(0, 1), item(0, 1)], vec![]).is_none());
        assert!(reconcile(vec![item(0, 1)], vec![item(0, 2)]).is_none());
        assert!(reconcile(vec![], (0..4).map(|id| item(id, 1)).collect()).is_none());
        let both = vec![item(0, 1), item(1, 4)];
        assert_eq!(reconcile(both.clone(), vec![item(1, 4), item(0, 1)]), Some(both));
        assert_eq!(reconcile(vec![], vec![item(0, 1)]), Some(vec![item(0, 1)]));
    }
}
