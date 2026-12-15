/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) const MIN_ID: u64 = 10_000_000_000_000_000;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Location {
    Guild(u64),
    Direct,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Evidence {
    Known(Location),
    NeedsCache,
}

pub(crate) fn evidence(guild: Option<u64>, channel_type: Option<u8>) -> Option<Evidence> {
    let direct = channel_type.is_some_and(|kind| matches!(kind, 1 | 3));
    match (guild, direct) {
        (Some(id), false) if id >= MIN_ID => Some(Evidence::Known(Location::Guild(id))),
        (None, true) => Some(Evidence::Known(Location::Direct)),
        (None, false) => Some(Evidence::NeedsCache),
        _ => None,
    }
}

impl Location {
    pub(crate) fn from_cache(guild: &str, channel_type: Option<u8>) -> Option<Self> {
        if guild.is_empty() {
            return channel_type.is_none_or(|kind| matches!(kind, 1 | 3)).then_some(Self::Direct);
        }
        let id = guild.parse::<u64>().ok()?;
        if id.to_string() != guild { return None; }
        match evidence(Some(id), channel_type)? {
            Evidence::Known(location) => Some(location),
            Evidence::NeedsCache => None,
        }
    }

    pub(crate) fn url(self, channel: u64, message: u64) -> Option<String> {
        if channel < MIN_ID || message < MIN_ID { return None; }
        let location = match self {
            Self::Guild(id) if id >= MIN_ID => id.to_string(),
            Self::Guild(_) => return None,
            Self::Direct => "@me".to_owned(),
        };
        Some(format!("https://discord.com/channels/{location}/{channel}/{message}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GUILD: u64 = 100_000_000_000_000_001;
    const CHANNEL: u64 = 100_000_000_000_000_002;
    const MESSAGE: u64 = 100_000_000_000_000_003;

    #[test]
    fn canonical_links_preserve_the_exact_discord_ids() {
        assert_eq!(Location::Guild(GUILD).url(CHANNEL, MESSAGE).as_deref(),
            Some("https://discord.com/channels/100000000000000001/100000000000000002/100000000000000003"));
        assert_eq!(Location::Direct.url(CHANNEL, MESSAGE).as_deref(),
            Some("https://discord.com/channels/@me/100000000000000002/100000000000000003"));
        assert_eq!(Location::Guild(0).url(CHANNEL, MESSAGE), None);
        assert_eq!(Location::Guild(GUILD).url(12, MESSAGE), None);
        assert_eq!(Location::Direct.url(CHANNEL, 0), None);
    }

    #[test]
    fn missing_server_metadata_is_distinguished_from_explicit_private_channels() {
        assert_eq!(evidence(Some(GUILD), None), Some(Evidence::Known(Location::Guild(GUILD))));
        assert_eq!(evidence(None, None), Some(Evidence::NeedsCache));
        assert_eq!(evidence(None, Some(0)), Some(Evidence::NeedsCache));
        for kind in [1, 3] {
            assert_eq!(evidence(None, Some(kind)), Some(Evidence::Known(Location::Direct)));
            assert_eq!(evidence(Some(GUILD), Some(kind)), None);
        }
    }

    #[test]
    fn cached_locations_refuse_conflicts_and_noncanonical_guild_ids() {
        assert_eq!(Location::from_cache("", None), Some(Location::Direct));
        assert_eq!(Location::from_cache("", Some(5)), None);
        assert_eq!(Location::from_cache(&GUILD.to_string(), Some(0)), Some(Location::Guild(GUILD)));
        assert_eq!(Location::from_cache(&GUILD.to_string(), Some(3)), None);
        for invalid in ["@me", "000100000000000000001", "18446744073709551616", "300", "100000000000000001\n"] {
            assert_eq!(Location::from_cache(invalid, None), None, "{invalid:?}");
        }
    }
}
