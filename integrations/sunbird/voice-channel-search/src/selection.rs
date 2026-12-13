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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Selection {
    pub(crate) channel: u64,
    pub(crate) selected: u64,
    expected_guild: Option<u64>,
}

#[derive(Clone, Copy)]
pub(crate) struct CacheWitness {
    guild: u64,
    selected_is_voice: bool,
}

impl CacheWitness {
    pub(crate) fn read(guild: &str, selected_is_voice: i64) -> Option<Self> {
        let id = guild.parse::<u64>().ok().filter(|&id| id != 0 && id.to_string() == guild)?;
        let selected_is_voice = match selected_is_voice {
            0 => false,
            1 => true,
            _ => return None,
        };
        Some(Self { guild: id, selected_is_voice })
    }
}

impl Selection {
    pub(crate) fn new(origin: Scope, foreground: Scope, selected: Option<u64>) -> Result<Self, SelectionError> {
        let channel = origin.channel.filter(|&id| id != 0).ok_or(SelectionError::NoServer)?;
        if origin.guild == Some(0) { return Err(SelectionError::NoServer); }
        if foreground.channel != Some(channel) || foreground.guild == Some(0)
            || origin.guild.zip(foreground.guild).is_some_and(|(origin, active)| origin != active)
        {
            return Err(SelectionError::ContextChanged);
        }
        let selected = selected.filter(|&id| id != 0).ok_or(SelectionError::NoChannel)?;
        Ok(Self { channel, selected, expected_guild: origin.guild.or(foreground.guild) })
    }

    pub(crate) fn finish(self, current: Scope, witness: Option<CacheWitness>) -> Result<u64, SelectionError> {
        if current.channel != Some(self.channel) || current.guild == Some(0)
            || self.expected_guild.zip(current.guild).is_some_and(|(earlier, active)| earlier != active)
        {
            return Err(SelectionError::ContextChanged);
        }
        let witnessed = witness.ok_or(SelectionError::NoServer)?;
        if [self.expected_guild, current.guild].into_iter().flatten().any(|id| id != witnessed.guild) {
            return Err(SelectionError::ContextChanged);
        }
        witnessed.selected_is_voice.then_some(self.selected).ok_or(SelectionError::NoChannel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GUILD: Scope = Scope { guild: Some(31), channel: Some(32) };
    const STOCK: Scope = Scope { guild: None, channel: Some(32) };

    #[test]
    fn picker_is_declared_for_guild_voice_and_stage_only() {
        assert_eq!(VOICE_CHANNEL_TYPES, [2, 13]);
    }

    #[test]
    fn stock_foreground_can_omit_guild_with_or_without_an_explicit_invocation_guild() {
        for origin in [GUILD, STOCK] {
            let selection = Selection::new(origin, STOCK, Some(99)).unwrap();
            assert_eq!(selection.finish(STOCK, CacheWitness::read("31", 1)), Ok(99));
            assert_eq!(selection.finish(STOCK, None), Err(SelectionError::NoServer));
            assert_eq!(selection.finish(STOCK, CacheWitness::read("31", 0)), Err(SelectionError::NoChannel));
        }
    }

    #[test]
    fn explicit_expected_guild_and_native_channel_conflicts_are_always_rejected() {
        let changed_guild = Scope { guild: Some(41), ..GUILD };
        let changed_channel = Scope { channel: Some(42), ..GUILD };
        assert_eq!(Selection::new(GUILD, changed_guild, Some(99)), Err(SelectionError::ContextChanged));
        assert_eq!(Selection::new(STOCK, changed_channel, Some(99)), Err(SelectionError::ContextChanged));
        let selection = Selection::new(GUILD, STOCK, Some(99)).unwrap();
        assert_eq!(selection.finish(changed_guild, CacheWitness::read("31", 1)), Err(SelectionError::ContextChanged));
        assert_eq!(selection.finish(changed_channel, CacheWitness::read("31", 1)), Err(SelectionError::ContextChanged));
        assert_eq!(selection.finish(STOCK, CacheWitness::read("41", 1)), Err(SelectionError::ContextChanged));
        let initially_explicit = Selection::new(STOCK, GUILD, Some(99)).unwrap();
        assert_eq!(initially_explicit.finish(STOCK, CacheWitness::read("41", 1)), Err(SelectionError::ContextChanged));
    }

    #[test]
    fn requires_a_valid_channel_option_and_exact_witness() {
        assert_eq!(Selection::new(GUILD, STOCK, None), Err(SelectionError::NoChannel));
        assert_eq!(Selection::new(GUILD, STOCK, Some(0)), Err(SelectionError::NoChannel));
        let unknown_channel = Scope { channel: None, ..GUILD };
        assert_eq!(Selection::new(unknown_channel, unknown_channel, Some(99)), Err(SelectionError::NoServer));
        for invalid in ["", "0", "03", "+3", "3e1", "18446744073709551616"] {
            assert!(CacheWitness::read(invalid, 1).is_none());
        }
        assert!(CacheWitness::read("31", 2).is_none());
    }
}
