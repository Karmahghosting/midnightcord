/* SPDX-License-Identifier: GPL-3.0-or-later */

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Selection {
    pub(crate) account: u64,
    pub(crate) channel: u64,
    pub(crate) guild: Option<u64>,
    pub(crate) message: u64,
}

impl Selection {
    pub(crate) fn new(
        account: Option<u64>,
        channel: Option<u64>,
        guild: Option<u64>,
        message_channel: Option<u64>,
        message_guild: Option<u64>,
        message: Option<u64>,
    ) -> Option<Self> {
        let account = account.filter(|id| *id != 0)?;
        let channel = channel.filter(|id| *id != 0)?;
        let message = message.filter(|id| *id != 0)?;
        if message_channel != Some(channel) || guild == Some(0) || message_guild == Some(0)
            || guild.zip(message_guild).is_some_and(|(active, selected)| active != selected)
        {
            return None;
        }
        Some(Self { account, channel, guild: message_guild.or(guild), message })
    }
}
