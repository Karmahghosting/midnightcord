/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::journal::Room;

const FIRST_TAG: u32 = 8;
#[cfg(target_arch = "wasm32")]
pub(crate) const EFFECT_EVENT: &str = "VOICE_CHANNEL_EFFECT_SEND";

pub(crate) struct SoundboardFeed<Lease> {
    scope: Option<(u64, Room)>,
    subscription: Option<(u32, Lease)>,
    next_tag: u32,
}

impl<Lease> Default for SoundboardFeed<Lease> {
    fn default() -> Self {
        Self { scope: None, subscription: None, next_tag: FIRST_TAG }
    }
}

impl<Lease> SoundboardFeed<Lease> {
    pub(crate) fn update(
        &mut self,
        owner_room: Option<(u64, Room)>,
        enabled: bool,
        subscribe: impl FnOnce(u32, Room) -> Option<Lease>,
    ) {
        let scope = owner_room.filter(|&(account, room)| enabled && account != 0
            && room.channel != 0 && room.guild.is_some_and(|guild| guild != 0));
        if self.scope == scope {
            return;
        }

        self.subscription = None;
        self.scope = scope;
        if let Some((_, room)) = scope {
            let tag = self.next_tag;
            self.next_tag = tag.checked_add(1).unwrap_or(FIRST_TAG);
            self.subscription = subscribe(tag, room).map(|lease| (tag, lease));
        }
    }

    pub(crate) fn owns(&self, tag: u32, owner: u64, room: Room) -> bool {
        self.scope == Some((owner, room))
            && self.subscription.as_ref().is_some_and(|(active, _)| *active == tag)
    }
}

pub(crate) fn soundboard_sender(
    expected: Room,
    guild: Option<u64>,
    channel: Option<u64>,
    user: Option<u64>,
    sound: Option<u64>,
) -> Option<u64> {
    if !expected.guild.is_some_and(|guild| guild != 0) || guild != expected.guild
        || expected.channel == 0 || channel != Some(expected.channel)
        || !sound.is_some_and(|id| id != 0)
    {
        return None;
    }
    user.filter(|&id| id != 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, rc::Rc};

    const ROOM: Room = Room { channel: 100, guild: Some(11) };
    const ANOTHER: Room = Room { channel: 200, ..ROOM };

    #[test]
    fn only_a_sound_event_in_the_confirmed_server_room_has_a_sender() {
        let expected = |guild, channel, user, sound| soundboard_sender(ROOM, guild, channel, user, sound);
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(42), Some(7)), Some(42));
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(42), Some(u64::MAX)), Some(42));
        // Emoji-only events, different guilds or rooms, and incomplete payloads.
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(42), None), None);
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(42), Some(0)), None);
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(0), Some(7)), None);
        assert_eq!(expected(None, Some(ROOM.channel), Some(42), Some(7)), None);
        assert_eq!(expected(Some(99), Some(ROOM.channel), Some(42), Some(7)), None);
        assert_eq!(expected(ROOM.guild, Some(ANOTHER.channel), Some(42), Some(7)), None);
        assert_eq!(soundboard_sender(Room { guild: None, ..ROOM }, None, Some(100), Some(42), Some(7)), None);
    }

    #[test]
    fn subscription_follows_the_confirmed_room_and_explicit_setting_without_reusing_stale_tags() {
        struct Lease(u32, Rc<RefCell<Vec<u32>>>);
        impl Drop for Lease {
            fn drop(&mut self) {
                self.1.borrow_mut().push(self.0);
            }
        }
        let dropped = Rc::new(RefCell::new(Vec::new()));
        let mut feed: SoundboardFeed<Lease> = SoundboardFeed::default();
        let subscribe = |tag, _| Some(Lease(tag, dropped.clone()));
        feed.update(None, true, |_, _| unreachable!());
        feed.update(Some((1, ROOM)), false, |_, _| unreachable!());
        feed.update(Some((1, ROOM)), true, subscribe);
        let tag = FIRST_TAG;
        assert!(feed.owns(tag, 1, ROOM));
        assert!(!feed.owns(tag, 2, ROOM));
        assert!(!feed.owns(tag, 1, ANOTHER));

        feed.update(Some((1, ROOM)), true, |_, _| unreachable!());
        feed.update(Some((2, ROOM)), true, subscribe);
        assert!(!feed.owns(tag, 2, ROOM));
        assert!(feed.owns(tag + 1, 2, ROOM));
        assert_eq!(dropped.borrow().as_slice(), [tag]);

        feed.update(Some((2, ANOTHER)), true, subscribe);
        assert!(!feed.owns(tag + 1, 2, ANOTHER));
        assert!(feed.owns(tag + 2, 2, ANOTHER));
        feed.update(Some((2, ANOTHER)), false, |_, _| unreachable!());
        assert!(!feed.owns(tag + 2, 2, ANOTHER));
        assert_eq!(dropped.borrow().as_slice(), [tag, tag + 1, tag + 2]);
    }

    #[test]
    fn builds_without_the_event_stay_inactive_without_retrying_on_every_voice_update() {
        let mut feed: SoundboardFeed<()> = SoundboardFeed::default();
        feed.update(Some((1, Room { guild: None, ..ROOM })), true, |_, _| unreachable!());
        feed.update(Some((1, ROOM)), true, |_, _| None);
        assert!(!feed.owns(FIRST_TAG, 1, ROOM));
        feed.update(Some((1, ROOM)), true, |_, _| unreachable!());
        feed.update(Some((1, ROOM)), false, |_, _| unreachable!());
        feed.update(Some((1, ROOM)), true, |_, _| Some(()));
        assert!(feed.owns(FIRST_TAG + 1, 1, ROOM));
    }
}
