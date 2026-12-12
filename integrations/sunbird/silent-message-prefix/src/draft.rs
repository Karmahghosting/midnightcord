/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) const PREFIX: &str = "@silent ";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct DraftPlace {
    pub channel: Option<u64>,
    pub guild: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) struct ButtonAuthority {
    pub tag: u32,
    pub account: Option<u64>,
}

impl ButtonAuthority {
    pub fn account_for_press(
        self,
        tag: u32,
        clicked_place: DraftPlace,
        active_place: DraftPlace,
        active_account: Option<u64>,
    ) -> Option<u64> {
        let active_account = active_account.filter(|&account| account != 0)?;
        if self.tag != tag
            || self.account.is_some_and(|account| account != active_account)
            || clicked_place != active_place
            || !active_place.channel.is_some_and(|channel| channel != 0)
            || active_place.guild == Some(0)
        {
            return None;
        }
        Some(active_account)
    }
}

#[cfg(test)]
mod tests {
    use super::{ButtonAuthority, DraftPlace, PREFIX};

    const BUTTON: ButtonAuthority = ButtonAuthority {
        tag: 1,
        account: Some(11),
    };
    const GUILD_CHANNEL: DraftPlace = DraftPlace {
        channel: Some(21),
        guild: Some(31),
    };

    #[test]
    fn exact_current_account_and_channel_permit_the_literal_draft_prefix() {
        assert_eq!(
            BUTTON.account_for_press(1, GUILD_CHANNEL, GUILD_CHANNEL, Some(11)),
            Some(11)
        );
        assert_eq!(PREFIX.as_bytes(), b"@silent ");
    }

    #[test]
    fn rejects_a_button_from_before_an_account_or_setting_change() {
        assert_eq!(
            BUTTON.account_for_press(1, GUILD_CHANNEL, GUILD_CHANNEL, Some(12)),
            None
        );
        let remounted = ButtonAuthority {
            tag: 2,
            account: Some(12),
        };
        assert_eq!(
            remounted.account_for_press(1, GUILD_CHANNEL, GUILD_CHANNEL, Some(12)),
            None
        );
    }

    #[test]
    fn rejects_navigation_and_places_without_a_usable_composer_target() {
        for active in [
            DraftPlace {
                channel: Some(22),
                ..GUILD_CHANNEL
            },
            DraftPlace {
                guild: Some(32),
                ..GUILD_CHANNEL
            },
            DraftPlace {
                channel: None,
                ..GUILD_CHANNEL
            },
        ] {
            assert_eq!(BUTTON.account_for_press(1, GUILD_CHANNEL, active, Some(11)), None);
        }
        for unavailable in [
            DraftPlace {
                channel: Some(0),
                ..GUILD_CHANNEL
            },
            DraftPlace {
                guild: Some(0),
                ..GUILD_CHANNEL
            },
        ] {
            assert_eq!(BUTTON.account_for_press(1, unavailable, unavailable, Some(11)), None);
        }
    }

    #[test]
    fn requires_a_tracked_account_even_when_button_mount_precedes_sign_in() {
        let unbound = ButtonAuthority {
            tag: 1,
            account: None,
        };
        let direct = DraftPlace {
            channel: Some(41),
            guild: None,
        };
        assert_eq!(unbound.account_for_press(1, direct, direct, None), None);
        assert_eq!(unbound.account_for_press(1, direct, direct, Some(0)), None);
        assert_eq!(unbound.account_for_press(1, direct, direct, Some(11)), Some(11));
    }
}
