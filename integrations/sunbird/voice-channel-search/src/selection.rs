/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) const VOICE_CHANNEL_TYPES: [u16; 2] = [2, 13];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Scope {
    pub(crate) guild: Option<u64>,
    pub(crate) channel: Option<u64>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SelectionError {
    NoServer,
    ContextChanged,
    NoChannel,
}

pub(crate) fn selected_channel(origin: Scope, foreground: Scope, selected: Option<u64>) -> Result<u64, SelectionError> {
    if origin.guild.is_none_or(|id| id == 0) || origin.channel.is_none_or(|id| id == 0) {
        return Err(SelectionError::NoServer);
    }
    if origin != foreground {
        return Err(SelectionError::ContextChanged);
    }
    selected.filter(|id| *id != 0).ok_or(SelectionError::NoChannel)
}

#[cfg(test)]
mod tests {
    use super::*;

    const GUILD: Scope = Scope { guild: Some(31), channel: Some(32) };

    #[test]
    fn picker_is_declared_for_guild_voice_and_stage_only() {
        assert_eq!(VOICE_CHANNEL_TYPES, [2, 13]);
    }

    #[test]
    fn accepts_the_explicit_value_only_in_the_current_server_and_channel() {
        assert_eq!(selected_channel(GUILD, GUILD, Some(99)), Ok(99));
        assert_eq!(selected_channel(GUILD, GUILD, None), Err(SelectionError::NoChannel));
        assert_eq!(selected_channel(GUILD, GUILD, Some(0)), Err(SelectionError::NoChannel));

        let changed_guild = Scope { guild: Some(41), ..GUILD };
        let changed_channel = Scope { channel: Some(42), ..GUILD };
        assert_eq!(selected_channel(GUILD, changed_guild, Some(99)), Err(SelectionError::ContextChanged));
        assert_eq!(selected_channel(GUILD, changed_channel, Some(99)), Err(SelectionError::ContextChanged));
    }

    #[test]
    fn requires_a_real_server_context() {
        let dm = Scope { guild: None, channel: Some(11) };
        assert_eq!(selected_channel(dm, dm, Some(99)), Err(SelectionError::NoServer));
        let unknown_channel = Scope { channel: None, ..GUILD };
        assert_eq!(selected_channel(unknown_channel, unknown_channel, Some(99)), Err(SelectionError::NoServer));
    }
}
