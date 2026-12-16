/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::num::NonZeroU64;

use crate::journal::Room;
use crate::room_feed::RoomFeed;

const FIRST_TAG: u32 = 8;
#[cfg(target_arch = "wasm32")]
pub(crate) const EFFECT_EVENT: &str = "VOICE_CHANNEL_EFFECT_SEND";

pub(crate) type SoundboardFeed<Lease> = RoomFeed<Lease, FIRST_TAG>;

pub(crate) fn soundboard_event(
    expected: Room,
    guild: Option<u64>,
    channel: Option<u64>,
    user: Option<u64>,
    sound: Option<u64>,
) -> Option<(u64, NonZeroU64)> {
    if !expected.guild.is_some_and(|guild| guild != 0) || guild != expected.guild
        || expected.channel == 0 || channel != Some(expected.channel)
    {
        return None;
    }
    Some((user.filter(|&id| id != 0)?, NonZeroU64::new(sound?)?))
}

pub(crate) fn sound_url(id: NonZeroU64) -> String {
    format!("https://cdn.discordapp.com/soundboard-sounds/{id}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, rc::Rc};

    const ROOM: Room = Room { channel: 100, guild: Some(11) };
    const ANOTHER: Room = Room { channel: 200, ..ROOM };

    #[test]
    fn only_a_sound_event_in_the_confirmed_server_room_has_a_sender() {
        let expected = |guild, channel, user, sound| soundboard_event(ROOM, guild, channel, user, sound);
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(42), Some(7)), Some((42, NonZeroU64::new(7).unwrap())));
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(42), Some(u64::MAX)), Some((42, NonZeroU64::MAX)));
        // Emoji-only events, different guilds or rooms, and incomplete payloads.
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(42), None), None);
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(42), Some(0)), None);
        assert_eq!(expected(ROOM.guild, Some(ROOM.channel), Some(0), Some(7)), None);
        assert_eq!(expected(None, Some(ROOM.channel), Some(42), Some(7)), None);
        assert_eq!(expected(Some(99), Some(ROOM.channel), Some(42), Some(7)), None);
        assert_eq!(expected(ROOM.guild, Some(ANOTHER.channel), Some(42), Some(7)), None);
        assert_eq!(soundboard_event(Room { guild: None, ..ROOM }, None, Some(100), Some(42), Some(7)), None);
    }

    #[test]
    fn uses_the_documented_discord_cdn_for_default_and_custom_sounds() {
        assert_eq!(sound_url(NonZeroU64::MIN), "https://cdn.discordapp.com/soundboard-sounds/1");
        assert_eq!(sound_url(NonZeroU64::MAX), "https://cdn.discordapp.com/soundboard-sounds/18446744073709551615");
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
        assert!(feed.owns(tag + 2, 2, ROOM));
        assert_eq!(dropped.borrow().as_slice(), [tag]);

        feed.update(Some((2, ANOTHER)), true, subscribe);
        assert!(!feed.owns(tag + 2, 2, ANOTHER));
        assert!(feed.owns(tag + 4, 2, ANOTHER));
        feed.update(Some((2, ANOTHER)), false, |_, _| unreachable!());
        assert!(!feed.owns(tag + 4, 2, ANOTHER));
        assert_eq!(dropped.borrow().as_slice(), [tag, tag + 2, tag + 4]);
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
        assert!(feed.owns(FIRST_TAG + 2, 1, ROOM));
    }
}
