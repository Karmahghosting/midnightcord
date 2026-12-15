/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use crate::discord_timestamp::parse_timestamp;
use crate::media::MediaMask;

pub(crate) const MAX_MESSAGES: usize = 16;
const ROOM_EXCLUSIONS: usize = 128;
pub(crate) const SESSION_DURATION: u64 = 30 * 60_000;
const MAX_ENTRIES: usize = 48;
const INLINE_VERSIONS: usize = 4;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(usize)]
pub(crate) enum CacheLimit { Small = 32, Medium = 64, Large = 128 }

impl CacheLimit {
    pub(crate) const VALUES: [Self; 3] = [Self::Small, Self::Medium, Self::Large];
    pub(crate) const DEFAULT: Self = Self::Large;

    pub(crate) fn from_setting(value: &str) -> Option<Self> {
        Self::VALUES.into_iter().find(|limit| limit.as_setting() == value)
    }

    pub(crate) fn as_setting(self) -> &'static str {
        match self {
            Self::Small => "32",
            Self::Medium => "64",
            Self::Large => "128",
        }
    }

    pub(crate) fn capacity(self) -> usize { self as usize }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(crate) struct Revision(pub(crate) u64, u32);

impl Revision {
    pub(crate) fn parse(text: &str, observed_at: u64) -> Option<Self> {
        let (millis, _) = parse_timestamp(text)?;
        if millis > observed_at.saturating_add(5 * 60_000) { return None; }
        let fraction = text.as_bytes().get(19..)?.strip_prefix(b".").unwrap_or_default();
        let mut digits = fraction.iter().copied().take_while(u8::is_ascii_digit).skip(3);
        let sub_millis = (0..6).fold(0, |value, _| value * 10 + u32::from(digits.next().unwrap_or(b'0') - b'0'));
        Some(Self(millis, sub_millis))
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct Version {
    pub(crate) edited: Option<Revision>,
    pub(crate) excerpt: Option<String>,
    pub(crate) has_link: Option<bool>,
    pub(crate) mention: Option<GhostMention>,
    pub(crate) media: Option<MediaMask>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind { Followed, Edited, Deleted }

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum GhostMention { Direct, General }

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Entry {
    pub(crate) message: u64,
    pub(crate) author: u64,
    pub(crate) at: u64,
    pub(crate) kind: Kind,
    pub(crate) before: Option<String>,
    pub(crate) after: Option<String>,
    pub(crate) has_link: Option<bool>,
    pub(crate) ghost_mention: Option<GhostMention>,
    pub(crate) media: Option<MediaMask>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Change { Edit(Revision), Remove }

#[derive(Clone, Copy)]
struct Pending {
    token: u64,
    change: Change,
    record: bool,
    retain_mention: bool,
    retain_media: bool,
}

struct Tracked {
    author: u64,
    latest: Version,
    deleted: bool,
    pending: Option<Pending>,
    rendered_at: Option<u64>,
}

pub(crate) struct Journal {
    started: u64,
    cache_limit: CacheLimit,
    tracked: BTreeMap<u64, Tracked>,
    next_token: u64,
    excluded: BTreeSet<u64>,
    redraw: BTreeSet<u64>,
    pub(crate) entries: VecDeque<Entry>,
}

impl Journal {
    pub(crate) fn new(started: u64, cache_limit: CacheLimit) -> Self {
        Self {
            started, cache_limit, tracked: BTreeMap::new(), next_token: 0, excluded: BTreeSet::new(),
            redraw: BTreeSet::new(), entries: VecDeque::new(),
        }
    }

    pub(crate) fn cache_limit(&self) -> CacheLimit { self.cache_limit }

    pub(crate) fn current(&self, now: u64) -> bool {
        now >= self.started && now - self.started < SESSION_DURATION
    }

    pub(crate) fn follow(&mut self, message: u64, author: u64, version: Version, now: u64) -> bool {
        if !self.current(now) || self.tracked.contains_key(&message)
            || !self.has_manual_capacity() || !self.make_space() {
            return false;
        }
        self.excluded.remove(&message);
        self.add(Entry {
            message, author, at: now, kind: Kind::Followed, before: None, after: version.excerpt.clone(),
            has_link: version.has_link, ghost_mention: None, media: None,
        });
        self.tracked.insert(message, Tracked { author, latest: version, deleted: false, pending: None, rendered_at: None });
        true
    }

    pub(crate) fn wants_render(&self, message: u64) -> bool {
        !self.tracked.contains_key(&message) && !self.excluded.contains(&message)
    }

    pub(crate) fn can_exclude(&self, message: u64, automatic: bool) -> bool {
        !self.excluded.contains(&message)
            && (automatic || self.tracked.contains_key(&message) || self.entries.iter().any(|entry| entry.message == message))
    }

    pub(crate) fn remember_rendered(&mut self, message: u64, author: u64, version: Version, now: u64) -> bool {
        if !self.current(now) || !self.wants_render(message) || !self.make_space() { return false; }
        self.tracked.insert(message, Tracked { author, latest: version, deleted: false, pending: None, rendered_at: Some(now) });
        true
    }

    pub(crate) fn pin_rendered(&mut self, message: u64, now: u64) {
        if !self.current(now) || !self.has_manual_capacity() { return; }
        let Some(tracked) = self.tracked.get_mut(&message).filter(|tracked| !tracked.deleted) else { return; };
        if tracked.rendered_at.take().is_none() { return; }
        let after = tracked.latest.excerpt.clone();
        let has_link = tracked.latest.has_link;
        let author = tracked.author;
        self.add(Entry { message, author, at: now, kind: Kind::Followed, before: None, after, has_link, ghost_mention: None, media: None });
    }

    pub(crate) fn author(&self, message: u64) -> Option<u64> {
        self.tracked.get(&message).filter(|tracked| !tracked.deleted).map(|tracked| tracked.author)
    }

    pub(crate) fn contains(&self, message: u64) -> bool { self.tracked.contains_key(&message) }

    pub(crate) fn has_capacity(&self) -> bool {
        self.has_manual_capacity() && (self.tracked.len() < self.cache_limit.capacity()
            || self.tracked.values().any(|tracked| tracked.rendered_at.is_some() && tracked.pending.is_none()))
    }

    fn has_manual_capacity(&self) -> bool {
        self.tracked.values().filter(|tracked| tracked.rendered_at.is_none()).count() < MAX_MESSAGES
    }

    fn make_space(&mut self) -> bool {
        if self.tracked.len() < self.cache_limit.capacity() { return true; }
        let victim = self.tracked.iter().filter(|(_, tracked)| tracked.pending.is_none())
            .filter_map(|(&id, tracked)| Some((id, (tracked.rendered_at?, !tracked.deleted))))
            .min_by_key(|(_, (at, active))| (*active, *at));
        let Some((victim, _)) = victim else { return false; };
        if !self.inline_versions(victim).is_empty() { self.redraw.insert(victim); }
        self.tracked.remove(&victim);
        true
    }

    // Keep exclusions for this entire room session. Refuse an additional exclusion
    // rather than allowing a newer draw of a previously excluded message.
    pub(crate) fn exclude(&mut self, message: u64) -> bool {
        if self.excluded.len() >= ROOM_EXCLUSIONS && !self.excluded.contains(&message) { return false; }
        self.excluded.insert(message);
        self.forget(message);
        true
    }

    pub(crate) fn begin(&mut self, message: u64, edit: Option<Revision>) -> Option<u64> {
        let tracked = self.tracked.get_mut(&message).filter(|tracked| !tracked.deleted)?;
        // The text revision can stay unchanged while Discord replaces embeds or mentions.
        // A read already in flight cannot supply metadata for that later event.
        if edit.is_some() {
            tracked.latest.mention = None;
            tracked.latest.media = None;
            if let Some(pending) = tracked.pending.as_mut() {
                pending.retain_mention = false;
                pending.retain_media = false;
            }
        }
        let pending = tracked.pending.map(|candidate| candidate.change);
        if matches!(pending, Some(Change::Remove)) { return None; }
        if let Some(edit) = edit {
            let pending = match pending {
                Some(Change::Edit(edit)) => Some(edit),
                _ => None,
            };
            if Some(edit) <= tracked.latest.edited || Some(edit) <= pending { return None; }
            // Until the new text is witnessed, the previous version cannot attest a later deletion.
            tracked.latest.has_link = None;
        }
        self.next_token = self.next_token.checked_add(1)?;
        tracked.pending = Some(Pending {
            token: self.next_token, change: edit.map_or(Change::Remove, Change::Edit), record: true,
            retain_mention: true, retain_media: true,
        });
        Some(self.next_token)
    }

    pub(crate) fn invalidate_mention(&mut self, message: u64) {
        let Some(tracked) = self.tracked.get_mut(&message) else { return; };
        tracked.latest.mention = None;
        if let Some(pending) = tracked.pending.as_mut() { pending.retain_mention = false; }
    }

    pub(crate) fn invalidate_media(&mut self, message: u64) {
        let Some(tracked) = self.tracked.get_mut(&message) else { return; };
        tracked.latest.media = None;
        if let Some(pending) = tracked.pending.as_mut() { pending.retain_media = false; }
    }

    pub(crate) fn pending(&self, message: u64, token: u64) -> bool {
        self.tracked.get(&message).is_some_and(|tracked| {
            !tracked.deleted && tracked.pending.is_some_and(|pending| pending.token == token)
        })
    }

    pub(crate) fn finish_edit(&mut self, message: u64, token: u64, verified: Option<Version>, record: bool) -> bool {
        if !self.pending(message, token) { return false; }
        let Some(tracked) = self.tracked.get_mut(&message) else { return false; };
        let Some(Pending { change: Change::Edit(expected), record: publish, retain_mention, retain_media, .. }) = tracked.pending else { return false; };
        tracked.pending = None;
        let Some(mut version) = verified.filter(|version| version.edited == Some(expected)) else { return false; };
        if !retain_mention { version.mention = None; }
        if !retain_media { version.media = None; }
        let before = std::mem::replace(&mut tracked.latest, version);
        if record && publish {
            let after = tracked.latest.excerpt.clone();
            let has_link = tracked.latest.has_link;
            let author = tracked.author;
            let media = tracked.latest.media;
            self.add(Entry {
                message, author, at: expected.0, kind: Kind::Edited, before: before.excerpt, after, has_link,
                ghost_mention: None, media,
            });
        }
        true
    }

    pub(crate) fn finish_removal(&mut self, message: u64, token: u64, absent: bool, at: u64) -> bool {
        if !self.pending(message, token) { return false; }
        let Some(tracked) = self.tracked.get_mut(&message) else { return false; };
        let Some(Pending { change: Change::Remove, record, .. }) = tracked.pending else { return false; };
        tracked.pending = None;
        if !absent { return false; }
        tracked.deleted = true;
        let before = tracked.latest.excerpt.take();
        let has_link = tracked.latest.has_link.take();
        let ghost_mention = tracked.latest.mention.take();
        let media = tracked.latest.media.take();
        if record {
            let author = tracked.author;
            self.add(Entry { message, author, at, kind: Kind::Deleted, before, after: None, has_link, ghost_mention, media });
        }
        true
    }

    pub(crate) fn inline_versions(&self, message: u64) -> Vec<&str> {
        let Some(tracked) = self.tracked.get(&message).filter(|tracked| !tracked.deleted) else { return Vec::new(); };
        let current = tracked.latest.excerpt.as_deref();
        let mut versions = Vec::new();
        for previous in self.entries.iter()
            .filter(|entry| entry.message == message && entry.kind == Kind::Edited)
            .filter_map(|entry| entry.before.as_deref())
        {
            if Some(previous) != current && !versions.contains(&previous) {
                versions.push(previous);
                if versions.len() == INLINE_VERSIONS { break; }
            }
        }
        versions
    }

    pub(crate) fn inline_ids(&self) -> Vec<u64> {
        self.entries.iter().filter(|entry| entry.kind == Kind::Edited && entry.before.is_some())
            .map(|entry| entry.message).collect::<BTreeSet<_>>().into_iter()
            .filter(|&id| !self.inline_versions(id).is_empty()).collect()
    }

    pub(crate) fn take_redraws(&mut self) -> BTreeSet<u64> { std::mem::take(&mut self.redraw) }

    pub(crate) fn erase_versions(&mut self, messages: &BTreeSet<u64>, now: u64) -> Option<usize> {
        if !self.current(now) || messages.is_empty() || messages.len() > MAX_ENTRIES
            || messages.iter().any(|id| *id == 0 || !self.entries.iter().any(|entry| entry.message == *id))
        {
            return None;
        }
        let before = self.entries.len();
        self.entries.retain(|entry| !messages.contains(&entry.message));
        for &message in messages {
            // An observation already under verification can still update the
            // tracked baseline, but may not put erased history back in the view.
            if let Some(pending) = self.tracked.get_mut(&message).and_then(|tracked| tracked.pending.as_mut()) {
                pending.record = false;
            }
            self.redraw.insert(message);
        }
        Some(before - self.entries.len())
    }

    pub(crate) fn forget(&mut self, message: u64) {
        self.tracked.remove(&message);
        self.entries.retain(|entry| entry.message != message);
    }

    fn add(&mut self, entry: Entry) {
        let position = self.entries.iter().position(|existing| existing.at <= entry.at).unwrap_or(self.entries.len());
        self.entries.insert(position, entry);
        if self.entries.len() > MAX_ENTRIES {
            if let Some(removed) = self.entries.pop_back().filter(|entry| entry.kind == Kind::Edited && entry.before.is_some()) {
                self.redraw.insert(removed.message);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(edited: Option<u64>, text: &str) -> Version {
        Version {
            edited: edited.map(|timestamp| Revision(timestamp, 0)), excerpt: Some(text.to_owned()), has_link: None,
            mention: None, media: None,
        }
    }

    #[test]
    fn link_presence_uses_the_witnessed_text_revision() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        let initial = Version { has_link: Some(true), ..version(None, "[lien masqué]") };
        assert!(journal.follow(3, 5, initial.clone(), 2));
        assert_eq!(journal.entries[0].has_link, Some(true));
        let plain = Version { has_link: Some(false), ..version(Some(8), "sans lien") };
        let edit = journal.begin(3, plain.edited).unwrap();
        assert!(journal.finish_edit(3, edit, Some(plain), true));
        assert_eq!(journal.entries[0].has_link, Some(false));
        let removal = journal.begin(3, None).unwrap();
        assert!(journal.finish_removal(3, removal, true, 9));
        assert_eq!(journal.entries[0].has_link, Some(false));

        assert!(journal.follow(4, 5, initial, 10));
        let edit = journal.begin(4, Some(Revision(20, 0))).unwrap();
        let removal = journal.begin(4, None).unwrap();
        let late = Version { has_link: Some(true), ..version(Some(20), "[lien masqué]") };
        assert!(!journal.finish_edit(4, edit, Some(late), true));
        assert!(journal.finish_removal(4, removal, true, 21));
        assert_eq!(journal.entries[0].has_link, None);
    }

    #[test]
    fn journal_facts_use_only_the_exact_verified_edit_and_last_verified_deleted_version() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        let image = MediaMask::from_bits(MediaMask::ATTACHMENT | MediaMask::IMAGE);
        let video = MediaMask::from_bits(MediaMask::EMBED | MediaMask::VIDEO);
        assert!(journal.follow(3, 5, Version { media: image, ..version(None, "début") }, 2));
        assert_eq!(journal.entries[0].media, None);
        let edit = journal.begin(3, version(Some(20), "visible").edited).unwrap();
        assert!(journal.finish_edit(3, edit, Some(Version { media: video, ..version(Some(20), "visible") }), true));
        assert_eq!(journal.entries[0].media, video);
        let removal = journal.begin(3, None).unwrap();
        assert!(journal.finish_removal(3, removal, true, 21));
        assert_eq!(journal.entries[0].media, video);

        let empty = MediaMask::from_bits(0);
        assert!(journal.remember_rendered(4, 5, Version { media: empty, ..version(None, "sans média") }, 22));
        let removal = journal.begin(4, None).unwrap();
        assert!(journal.finish_removal(4, removal, true, 23));
        assert_eq!(journal.entries[0].media, empty);
    }

    #[test]
    fn changed_or_unverified_inventory_is_unknown_until_a_fresh_revision() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        let image = MediaMask::from_bits(MediaMask::ATTACHMENT | MediaMask::IMAGE);
        for id in [3, 4] {
            assert!(journal.follow(id, 5, Version { media: image, ..version(None, "début") }, 2));
        }

        let superseded = journal.begin(3, version(Some(20), "modifié").edited).unwrap();
        let removal = journal.begin(3, None).unwrap();
        let old = Version { media: image, ..version(Some(20), "modifié") };
        assert!(!journal.finish_edit(3, superseded, Some(old.clone()), true));
        assert!(journal.finish_removal(3, removal, true, 21));
        assert_eq!(journal.entries[0].media, None);

        let edit = journal.begin(4, old.edited).unwrap();
        journal.invalidate_media(4);
        assert!(journal.finish_edit(4, edit, Some(old), true));
        assert_eq!(journal.entries[0].media, None);
        let refreshed = Version { media: image, ..version(Some(22), "confirmé") };
        let edit = journal.begin(4, refreshed.edited).unwrap();
        assert!(journal.finish_edit(4, edit, Some(refreshed), false));
        let removal = journal.begin(4, None).unwrap();
        assert!(journal.finish_removal(4, removal, true, 23));
        assert_eq!(journal.entries[0].media, image);
    }

    #[test]
    fn a_same_revision_update_invalidates_existing_and_in_flight_media_evidence() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        let image = MediaMask::from_bits(MediaMask::EMBED | MediaMask::IMAGE);
        let unchanged = Version { media: image, ..version(Some(10), "aperçu") };
        assert!(journal.follow(3, 5, unchanged.clone(), 11));
        assert!(journal.begin(3, unchanged.edited).is_none());
        let removal = journal.begin(3, None).unwrap();
        assert!(journal.finish_removal(3, removal, true, 12));
        assert_eq!(journal.entries[0].media, None);

        assert!(journal.follow(4, 5, version(None, "début"), 14));
        let edit = Version { media: image, ..version(Some(20), "aperçu") };
        let first = journal.begin(4, edit.edited).unwrap();
        assert!(journal.begin(4, edit.edited).is_none());
        assert!(journal.finish_edit(4, first, Some(edit), true));
        assert_eq!(journal.entries[0].media, None);
    }

    #[test]
    fn only_a_confirmed_removal_uses_the_most_recent_verified_mention() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        assert!(journal.follow(3, 5, Version { mention: Some(GhostMention::Direct), ..version(None, "début") }, 2));
        assert_eq!(journal.entries[0].ghost_mention, None);
        let absent = journal.begin(3, None).unwrap();
        assert!(!journal.finish_removal(3, absent, false, 3));
        assert_eq!(journal.entries.len(), 1);
        let edit = journal.begin(3, Some(Revision(20, 0))).unwrap();
        assert!(journal.finish_edit(3, edit, Some(Version {
            mention: Some(GhostMention::General), ..version(Some(20), "visible")
        }), true));
        assert_eq!(journal.entries[0].ghost_mention, None);
        let removed = journal.begin(3, None).unwrap();
        assert!(journal.finish_removal(3, removed, true, 21));
        assert_eq!(journal.entries[0].ghost_mention, Some(GhostMention::General));
    }

    #[test]
    fn pending_or_unverifiable_updates_cannot_publish_an_old_mention_on_removal() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        assert!(journal.follow(3, 5, Version { mention: Some(GhostMention::Direct), ..version(None, "début") }, 2));
        let stale_edit = journal.begin(3, Some(Revision(20, 0))).unwrap();
        let removed = journal.begin(3, None).unwrap();
        assert!(!journal.finish_edit(3, stale_edit, Some(version(Some(20), "inaccessible")), true));
        assert!(journal.finish_removal(3, removed, true, 21));
        assert_eq!(journal.entries[0].ghost_mention, None);

        assert!(journal.follow(4, 5, version(None, "message"), 22));
        let edit = journal.begin(4, Some(Revision(23, 0))).unwrap();
        journal.invalidate_mention(4);
        assert!(journal.finish_edit(4, edit, Some(Version {
            mention: Some(GhostMention::General), ..version(Some(23), "partiel")
        }), true));
        let removed = journal.begin(4, None).unwrap();
        assert!(journal.finish_removal(4, removed, true, 24));
        assert_eq!(journal.entries[0].ghost_mention, None);
    }

    #[test]
    fn erasing_live_versions_keeps_tracking_and_does_not_restore_pending_history() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        assert!(journal.follow(3, 5, version(None, "début"), 2));
        assert!(journal.follow(4, 6, version(None, "autre message"), 2));
        let edit = journal.begin(3, Some(Revision(20, 0))).unwrap();
        assert!(journal.finish_edit(3, edit, Some(version(Some(20), "visible")), true));
        assert_eq!(journal.inline_versions(3), ["début"]);
        let pending = journal.begin(3, Some(Revision(21, 0))).unwrap();
        let rows_before = journal.entries.len();

        assert_eq!(journal.erase_versions(&BTreeSet::from([3, 9]), 22), None);
        assert_eq!(journal.entries.len(), rows_before);
        assert_eq!(journal.erase_versions(&BTreeSet::from([3]), 1 + SESSION_DURATION), None);
        assert_eq!(journal.erase_versions(&BTreeSet::from([3]), 22), Some(2));
        assert_eq!(journal.entries.len(), 1);
        assert_eq!(journal.entries[0].message, 4);
        assert!(journal.inline_versions(3).is_empty());
        assert_eq!(journal.take_redraws(), BTreeSet::from([3]));
        assert_eq!(journal.author(3), Some(5));
        assert!(!journal.wants_render(3));

        assert!(journal.finish_edit(3, pending, Some(version(Some(21), "intermédiaire")), true));
        assert_eq!(journal.entries.len(), 1);
        let future = journal.begin(3, Some(Revision(23, 0))).unwrap();
        assert!(journal.finish_edit(3, future, Some(version(Some(23), "nouveau texte")), true));
        assert_eq!(journal.entries[0].before.as_deref(), Some("intermédiaire"));
        assert_eq!(journal.entries[0].after.as_deref(), Some("nouveau texte"));
    }

    #[test]
    fn erasure_does_not_redisplay_a_removal_that_was_pending_at_confirmation() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        assert!(journal.follow(3, 5, version(None, "visible"), 2));
        let pending = journal.begin(3, None).unwrap();
        assert_eq!(journal.erase_versions(&BTreeSet::new(), 4), None);
        assert_eq!(journal.erase_versions(&BTreeSet::from([3]), 4), Some(1));
        assert_eq!(journal.erase_versions(&BTreeSet::from([3]), 4), None);
        assert!(journal.finish_removal(3, pending, true, 4));
        assert!(journal.entries.is_empty());
        assert_eq!(journal.author(3), None);
        assert!(journal.contains(3));
    }

    #[test]
    fn requires_exact_editor_revision_and_keeps_before_and_after() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        assert!(journal.follow(3, 5, version(None, "début"), 2));
        let first = journal.begin(3, Some(Revision(20, 0))).unwrap();
        let newer = journal.begin(3, Some(Revision(21, 0))).unwrap();
        assert!(!journal.pending(3, first));
        journal.finish_edit(3, first, Some(version(Some(20), "stale")), true);
        journal.finish_edit(3, newer, Some(version(Some(20), "wrong")), true);
        assert_eq!(journal.entries.len(), 1);
        let retry = journal.begin(3, Some(Revision(21, 0))).unwrap();
        journal.finish_edit(3, retry, Some(version(Some(21), "suite")), true);
        assert_eq!(journal.entries[0].before.as_deref(), Some("début"));
        assert_eq!(journal.entries[0].after.as_deref(), Some("suite"));
        assert!(journal.begin(3, Some(Revision(20, 0))).is_none());
    }

    #[test]
    fn confirmed_deletion_invalidates_edit_and_forgets_all_rows_on_request() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        journal.follow(3, 5, version(None, "visible"), 2);
        let editing = journal.begin(3, Some(Revision(20, 0))).unwrap();
        let deleting = journal.begin(3, None).unwrap();
        journal.finish_edit(3, editing, Some(version(Some(20), "stale")), true);
        assert!(journal.begin(3, Some(Revision(21, 0))).is_none());
        journal.finish_removal(3, deleting, false, 21);
        assert_eq!(journal.author(3), Some(5));
        let verified_deletion = journal.begin(3, None).unwrap();
        journal.finish_removal(3, verified_deletion, true, 23);
        assert_eq!(journal.author(3), None);
        assert!(journal.contains(3));
        assert_eq!(journal.entries[0].before.as_deref(), Some("visible"));
        journal.forget(3);
        assert!(journal.entries.is_empty());
    }

    #[test]
    fn forgetting_a_message_revokes_pending_reads_even_after_following_it_again() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        assert!(journal.follow(3, 5, version(None, "ancien"), 2));
        let abandoned = journal.begin(3, Some(Revision(30, 0))).unwrap();
        journal.forget(3);
        assert!(journal.follow(3, 5, version(None, "nouveau"), 4));
        let pending = journal.begin(3, Some(Revision(30, 0))).unwrap();
        journal.finish_edit(3, abandoned, Some(version(Some(30), "périmé")), true);
        journal.finish_edit(3, pending, Some(version(Some(30), "correct")), true);
        assert_eq!(journal.entries.front().unwrap().before.as_deref(), Some("nouveau"));
        assert_eq!(journal.entries.front().unwrap().after.as_deref(), Some("correct"));
    }

    #[test]
    fn supported_cache_limits_cap_manual_and_automatic_versions_together() {
        assert_eq!(CacheLimit::DEFAULT, CacheLimit::Large);
        assert_eq!(CacheLimit::VALUES.map(CacheLimit::capacity), [32, 64, 128]);
        for invalid in ["", "31", "065", " 128", "256"] {
            assert_eq!(CacheLimit::from_setting(invalid), None);
        }

        for limit in CacheLimit::VALUES {
            assert_eq!(CacheLimit::from_setting(limit.as_setting()), Some(limit));
            let capacity = limit.capacity() as u64;
            let mut journal = Journal::new(1, limit);
            assert_eq!(journal.cache_limit(), limit);
            assert!(journal.follow(1, 200, version(None, "manuel"), 2));
            for id in 2..=capacity {
                assert!(journal.remember_rendered(id, 200, version(None, "visible"), id + 2));
            }
            assert_eq!(journal.tracked.len(), limit.capacity());
            let pending = journal.begin(2, Some(Revision(300, 0))).unwrap();
            assert!(journal.remember_rendered(capacity + 1, 200, version(None, "nouveau"), 200));
            assert_eq!(journal.tracked.len(), limit.capacity());
            assert!(journal.pending(2, pending));
            assert!(!journal.contains(3));
            assert!(journal.follow(capacity + 2, 200, version(None, "autorise"), 201));
            assert_eq!(journal.tracked.len(), limit.capacity());
            assert!(journal.contains(1));
            assert!(journal.pending(2, pending));
            assert!(!journal.contains(4));
            assert_eq!(journal.entries.len(), 2);
        }
    }

    #[test]
    fn a_full_cache_cannot_displace_pending_rows_but_can_pin_an_existing_row() {
        let limit = CacheLimit::Small;
        let capacity = limit.capacity() as u64;
        let mut journal = Journal::new(1, limit);
        for id in 1..=capacity {
            assert!(journal.remember_rendered(id, 200, version(None, "visible"), id + 2));
        }
        let unfinished: Vec<_> = (1..=capacity).map(|id| {
            (id, journal.begin(id, Some(Revision(100, 0))).unwrap())
        }).collect();

        let next = capacity + 1;
        assert!(!journal.has_capacity());
        assert!(!journal.follow(next, 200, version(None, "nouveau"), 101));
        assert!(!journal.remember_rendered(next, 200, version(None, "nouveau"), 101));
        journal.pin_rendered(1, 101);
        assert_eq!(journal.entries.front().unwrap().message, 1);
        assert!(unfinished.iter().all(|&(id, pending)| journal.pending(id, pending)));

        assert!(journal.finish_edit(1, unfinished[0].1, Some(version(Some(100), "valide")), true));
        assert!(!journal.has_capacity());
        assert!(journal.finish_edit(2, unfinished[1].1, Some(version(Some(100), "valide")), true));
        assert!(journal.has_capacity());
        assert!(journal.follow(next, 200, version(None, "nouveau"), 102));
        assert_eq!(journal.tracked.len(), limit.capacity());
        assert!(journal.contains(1));
        assert!(!journal.contains(2));
        assert!(journal.entries.iter().any(|entry| entry.message == 2 && entry.kind == Kind::Edited));
        assert!(unfinished[2..].iter().all(|&(id, pending)| journal.pending(id, pending)));
    }

    #[test]
    fn bounded_automatic_anchors_do_not_fill_the_journal_or_displace_manual_and_pending_messages() {
        let mut journal = Journal::new(1, CacheLimit::Medium);
        assert!(journal.follow(90, 50, version(None, "manuel"), 2));
        for id in 1..journal.cache_limit().capacity() as u64 {
            assert!(journal.remember_rendered(id, 50, version(None, "aperçu"), id + 2));
        }
        assert_eq!(journal.entries.len(), 1);
        let pending = journal.begin(1, Some(Revision(200, 0))).unwrap();
        assert!(journal.remember_rendered(91, 50, version(None, "nouveau"), 100));
        assert!(journal.contains(90));
        assert!(journal.pending(1, pending));
        assert!(!journal.contains(2));
        journal.pin_rendered(3, 104);
        assert!(journal.can_exclude(2, true));
        assert!(journal.exclude(2));
        assert!(!journal.can_exclude(2, true));
        assert!(journal.exclude(91));
        assert!(!journal.wants_render(91));
        assert!(!journal.remember_rendered(91, 50, version(None, "refusé"), 110));
        assert!(journal.follow(91, 50, version(None, "autorisé"), 115));
        assert_eq!(journal.entries.len(), 3);
    }

    #[test]
    fn evicting_an_old_history_row_or_an_automatic_anchor_invalidates_its_message() {
        let mut journal = Journal::new(1, CacheLimit::Medium);
        assert!(journal.follow(9, 20, version(None, "début"), 2));
        let initial = journal.begin(9, Some(Revision(3, 0))).unwrap();
        assert!(journal.finish_edit(9, initial, Some(version(Some(3), "suite")), true));
        assert!(journal.follow(10, 20, version(None, "autre"), 4));
        for n in 5..=55 {
            let token = journal.begin(10, Some(Revision(n, 0))).unwrap();
            assert!(journal.finish_edit(10, token, Some(version(Some(n), &format!("version {n}"))), true));
        }
        assert!(journal.take_redraws().contains(&9));
        assert!(journal.inline_versions(9).is_empty());

        for id in 1..=journal.cache_limit().capacity() as u64 - 2 {
            journal.remember_rendered(id + 100, 50, version(None, "affiché"), id + 58);
        }
        let edit = journal.begin(101, Some(Revision(140, 0))).unwrap();
        assert!(journal.finish_edit(101, edit, Some(version(Some(140), "corrigé")), true));
        assert_eq!(journal.inline_versions(101), ["affiché"]);
        assert!(journal.inline_ids().contains(&101));
        assert!(journal.remember_rendered(999, 50, version(None, "affiché"), 150));
        assert!(!journal.contains(101));
        assert!(!journal.inline_ids().contains(&101));
        assert!(journal.take_redraws().contains(&101));
    }

    #[test]
    fn inline_history_uses_distinct_observed_versions_and_disappears_on_deletion_or_exclusion() {
        let mut journal = Journal::new(1, CacheLimit::DEFAULT);
        assert!(journal.follow(9, 20, version(None, "original"), 2));
        for n in 3..=9 {
            let token = journal.begin(9, Some(Revision(n, 0))).unwrap();
            assert!(journal.finish_edit(9, token, Some(version(Some(n), &format!("version {n}"))), true));
        }
        assert_eq!(journal.inline_versions(9), ["version 8", "version 7", "version 6", "version 5"]);
        let ignored = journal.begin(9, Some(Revision(20, 0))).unwrap();
        assert!(journal.finish_edit(9, ignored, Some(version(Some(20), "privé")), false));
        assert_eq!(journal.entries.front().unwrap().after.as_deref(), Some("version 9"));
        let deleted = journal.begin(9, None).unwrap();
        assert!(journal.finish_removal(9, deleted, true, 21));
        assert_eq!(journal.entries.front().unwrap().before.as_deref(), Some("privé"));
        assert!(journal.inline_versions(9).is_empty());
        assert!(journal.exclude(9));
        assert!(journal.inline_versions(9).is_empty());
    }

    #[test]
    fn accepts_the_full_selection_limit_and_enforces_session_expiration() {
        let mut journal = Journal::new(100, CacheLimit::DEFAULT);
        for id in 1..=MAX_MESSAGES as u64 {
            assert!(journal.follow(id, 5, version(None, "visible"), 101));
        }
        assert!(!journal.has_capacity());
        assert!(!journal.follow(100, 5, version(None, "néant"), 101));
        assert!(!journal.current(99));
        assert!(!journal.current(100 + SESSION_DURATION));
        let now = Revision::parse("2026-12-15T12:00:00Z", u64::MAX).unwrap().0;
        assert!(Revision::parse("2026-02-29T12:00:00Z", now).is_none());
        assert!(Revision::parse("2026-12-15T12:06:00Z", now).is_none());
        assert_eq!(Revision::parse("2026-12-15T13:00:00+01:00", now), Some(Revision(now, 0)));
        let first = Revision::parse("2026-12-15T12:00:00.123400Z", now).unwrap();
        let later = Revision::parse("2026-12-15T13:00:00.123401+01:00", now).unwrap();
        assert_eq!(first, Revision(now + 123, 400_000));
        assert_eq!(later.0, first.0);
        assert!(later > first);
        assert_eq!(first, Revision::parse("2026-12-15T12:00:00.1234Z", now).unwrap());
    }
}
