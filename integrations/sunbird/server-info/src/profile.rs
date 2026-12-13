/*
 * Midnightcord port of Vencord ServerInfo by Ven, Nuckyz and Z1xus.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

pub(crate) fn label(value: &str, max_chars: usize) -> Option<String> {
    let value: String = value
        .trim()
        .chars()
        .filter(|&ch| !ch.is_control() && !matches!(ch, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .take(max_chars)
        .collect();
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

pub(crate) fn snowflake(value: &str) -> Option<u64> {
    let id: u64 = value.parse().ok()?;
    (id != 0 && id.to_string() == value).then_some(id)
}

pub(crate) fn verification(level: i64) -> Option<&'static str> {
    match level {
        0 => Some("Aucune"),
        1 => Some("Faible"),
        2 => Some("Moyenne"),
        3 => Some("Élevée"),
        4 => Some("Très élevée"),
        _ => None,
    }
}

pub(crate) fn vanity_invite(code: &str) -> Option<String> {
    if code.is_empty()
        || code.len() > 32
        || !code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return None;
    }
    Some(format!("discord.gg/{code}"))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Asset {
    Icon,
    Banner,
    OwnerAvatar,
}

impl Asset {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::Icon => "Icône du serveur",
            Self::Banner => "Bannière du serveur",
            Self::OwnerAvatar => "Avatar du propriétaire",
        }
    }

    pub(crate) fn dimensions(self) -> (u32, u32) {
        match self {
            Self::Icon => (320, 320),
            Self::Banner => (512, 288),
            Self::OwnerAvatar => (256, 256),
        }
    }

    pub(crate) fn cdn_url(self, guild: u64, hash: &str) -> Option<String> {
        if guild == 0 { return None; }
        let format = image_format(hash)?;
        let (path, size) = match self {
            Self::Icon => ("icons", 512),
            Self::Banner => ("banners", 1024),
            Self::OwnerAvatar => return None,
        };
        Some(format!(
            "https://cdn.discordapp.com/{path}/{guild}/{hash}.{format}?size={size}"
        ))
    }
}

fn image_format(hash: &str) -> Option<&'static str> {
    let (hex, format) = match hash.strip_prefix("a_") {
        Some(animated) => (animated, "gif"),
        None => (hash, "png"),
    };
    (hex.len() == 32 && hex.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))).then_some(format)
}

pub(crate) fn owner_avatar(guild: u64, owner: u64, member_hash: Option<&str>, user_hash: Option<&str>) -> Option<String> {
    if guild == 0 || owner == 0 { return None; }
    if let Some(hash) = member_hash && let Some(format) = image_format(hash) {
        return Some(format!("https://cdn.discordapp.com/guilds/{guild}/users/{owner}/avatars/{hash}.{format}?size=256"));
    }
    let hash = user_hash?;
    let format = image_format(hash)?;
    Some(format!("https://cdn.discordapp.com/avatars/{owner}/{hash}.{format}?size=256"))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Panel {
    Details,
    Preview(Asset),
}

pub(crate) const PANEL_TAGS: u32 = 5;

pub(crate) fn select_panel(
    tag: u32,
    base_tag: u32,
    account: u64,
    foreground: Option<u64>,
    current: Panel,
) -> Option<Panel> {
    if Some(account) != foreground || account == 0 {
        return None;
    }
    match (current, tag.checked_sub(base_tag)) {
        (Panel::Details, Some(1)) => Some(Panel::Preview(Asset::Icon)),
        (Panel::Details, Some(2)) => Some(Panel::Preview(Asset::Banner)),
        (Panel::Preview(_), Some(3)) => Some(Panel::Details),
        (Panel::Details, Some(4)) => Some(Panel::Preview(Asset::OwnerAvatar)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricts_text_without_splitting_unicode() {
        assert_eq!(label(" café ✨ ", 5).as_deref(), Some("café"));
        assert_eq!(label("a\u{202e}b\u{0}c✨x", 4).as_deref(), Some("abc✨"));
        assert_eq!(label(" \u{2069} ", 10), None);
    }

    #[test]
    fn rejects_bad_ids_and_unknown_verification_levels() {
        assert_eq!(snowflake("100000000000000001"), Some(100000000000000001));
        for value in ["0", "+42", " 42", "042", "18446744073709551616"] {
            assert_eq!(snowflake(value), None);
        }
        assert_eq!(verification(3), Some("Élevée"));
        assert_eq!(verification(5), None);
    }

    #[test]
    fn displays_only_a_vanity_code_as_plain_text() {
        assert_eq!(
            vanity_invite("Aperture-France"),
            Some("discord.gg/Aperture-France".into())
        );
        for invalid in [
            "",
            "../foo",
            "foo?secret=1",
            "site.fr",
            "code\r\n",
            "é",
            "234567890123456789012345678901234",
        ] {
            assert_eq!(vanity_invite(invalid), None);
        }
    }

    #[test]
    fn preview_accepts_only_discord_hashes_and_exact_official_paths() {
        let hash = "0123456789abcdef0123456789abcdef";
        let animated = format!("a_{hash}");
        let guild = 123456789012345679;
        assert_eq!(Asset::Icon.title(), "Icône du serveur");
        assert_eq!(Asset::Icon.dimensions(), (320, 320));
        assert_eq!(Asset::Banner.title(), "Bannière du serveur");
        assert_eq!(Asset::Banner.dimensions(), (512, 288));
        assert_eq!(
            Asset::Icon.cdn_url(guild, hash),
            Some(format!("https://cdn.discordapp.com/icons/{guild}/{hash}.png?size=512"))
        );
        assert_eq!(
            Asset::Banner.cdn_url(guild, &animated),
            Some(format!(
                "https://cdn.discordapp.com/banners/{guild}/{animated}.gif?size=1024"
            ))
        );
        for invalid in [
            "https://example.com/image.png",
            "a_",
            "../../",
            "0123456789abcdef0123456789abcdef\0",
            "0123456789abcdef0123456789abcdeF",
        ] {
            assert_eq!(Asset::Icon.cdn_url(guild, invalid), None);
        }
        assert_eq!(Asset::Banner.cdn_url(0, hash), None);
    }

    #[test]
    fn routes_only_buttons_from_the_active_panel_and_same_account() {
        let active = 100;
        let panel = Panel::Details;
        assert_eq!(
            select_panel(active + 1, active, 4, Some(4), panel),
            Some(Panel::Preview(Asset::Icon))
        );
        assert_eq!(
            select_panel(active + 2, active, 4, Some(4), panel),
            Some(Panel::Preview(Asset::Banner))
        );
        assert_eq!(
            select_panel(active + 3, active, 4, Some(4), Panel::Preview(Asset::Icon)),
            Some(panel)
        );
        assert_eq!(
            select_panel(active + PANEL_TAGS + 1, active, 4, Some(4), panel),
            None
        );
        assert_eq!(select_panel(active + 1, active, 4, Some(5), panel), None);
        assert_eq!(select_panel(active + 2, active, 4, None, panel), None);
        assert_eq!(select_panel(active + 3, active, 4, Some(4), panel), None);
        assert_eq!(select_panel(active + 4, active, 4, Some(4), panel), Some(Panel::Preview(Asset::OwnerAvatar)));
        assert_eq!(select_panel(active + 4, active, 4, Some(5), panel), None);
        assert_eq!(select_panel(active + 4, active, 4, Some(4), Panel::Preview(Asset::OwnerAvatar)), None);
    }

    #[test]
    fn owner_preview_prefers_the_exact_guild_avatar_and_validates_both_hashes() {
        let guild = 123456789012345679;
        let owner = 223456789012345679;
        let hash = "0123456789abcdef0123456789abcdef";
        let animated = format!("a_{hash}");
        assert_eq!(owner_avatar(guild, owner, Some(&animated), Some(hash)),
            Some(format!("https://cdn.discordapp.com/guilds/{guild}/users/{owner}/avatars/{animated}.gif?size=256")));
        assert_eq!(owner_avatar(guild, owner, Some("../private"), Some(hash)),
            Some(format!("https://cdn.discordapp.com/avatars/{owner}/{hash}.png?size=256")));
        assert_eq!(owner_avatar(guild, owner, None, Some("https://example.com/avatar")), None);
        assert_eq!(owner_avatar(guild, 0, Some(hash), Some(hash)), None);
    }
}
