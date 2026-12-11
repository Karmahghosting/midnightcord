/* SPDX-License-Identifier: GPL-3.0-or-later */

const MAX_UTF16: usize = 2_000;
const MAX_UTF8: usize = MAX_UTF16 * 3;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Selection {
    account: u64,
    channel: u64,
    message: u64,
}

impl Selection {
    pub(crate) fn new(
        account: Option<u64>,
        channel: Option<u64>,
        message_channel: Option<u64>,
        message: Option<u64>,
    ) -> Option<Self> {
        let account = account.filter(|id| *id != 0)?;
        let channel = channel.filter(|id| *id != 0)?;
        let message = message.filter(|id| *id != 0)?;
        (message_channel == Some(channel)).then_some(Self { account, channel, message })
    }
}

#[derive(Default)]
pub(crate) struct Menu {
    foreground: Option<u64>,
    selected: Option<Selection>,
}

impl Menu {
    pub(crate) fn switched(&mut self, account: u64) {
        self.foreground = Some(account);
        self.selected = None;
    }

    pub(crate) fn show(&mut self, selected: Option<Selection>) -> bool {
        self.selected = selected.filter(|selection| {
            self.foreground.is_none_or(|account| account == selection.account)
        });
        self.selected.is_some()
    }

    pub(crate) fn press(&mut self, selected: Option<Selection>) -> bool {
        self.selected.take().is_some_and(|expected| selected == Some(expected))
    }
}

fn hidden_character(character: char) -> bool {
    (character.is_control() && !matches!(character, '\r' | '\n' | '\t'))
        || matches!(character, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

fn credential_token(token: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "npm_", "hf_", "gsk_", "sk_", "sk-",
        "xoxb-", "xoxa-", "xoxp-", "xoxr-", "xoxs-", "aiza", "mfa.", "mca1.", "mct1.", "mct-link.", "mc1.",
    ];
    if PREFIXES.iter().any(|prefix| token.strip_prefix(prefix).is_some_and(|rest| rest.len() >= 16)) {
        return true;
    }
    let mut parts = token.split('.');
    let shape = (parts.next(), parts.next(), parts.next(), parts.next());
    matches!(shape, (Some(user), Some(time), Some(sig), None)
        if (20..=40).contains(&user.len()) && (6..=8).contains(&time.len()) && (25..=110).contains(&sig.len()))
}

fn credential_assignment(text: &str) -> bool {
    const LABELS: &[&str] = &[
        "api_key", "api-key", "apikey", "token", "client_secret", "client-secret", "secret", "password", "passwd",
        "pwd", "authorization", "bearer",
    ];
    LABELS.iter().any(|label| {
        text.match_indices(label).any(|(index, _)| {
            if text.as_bytes()[..index].last().is_some_and(u8::is_ascii_alphanumeric) {
                return false;
            }
            let tail = &text[index + label.len()..];
            let rest = tail.trim_start_matches([' ', '\t', '\'', '"']);
            let value = match *label {
                "bearer" if tail.starts_with([' ', '\t']) => rest,
                _ => match rest.strip_prefix(['=', ':']) {
                    Some(value) => value.trim_start_matches([' ', '\t', '\'', '"']),
                    None => return false,
                },
            };
            value.split_ascii_whitespace().next().is_some_and(|token| token.len() >= 8)
        })
    })
}

fn unsafe_link(text: &str) -> bool {
    text.contains("cdn.discordapp.com/attachments/")
        || text.contains("cdn.discordapp.com/ephemeral-attachments/")
        || text.contains("media.discordapp.net/attachments/")
        || text.contains("media.discordapp.net/ephemeral-attachments/")
        || text.match_indices("://").any(|(index, _)| {
            let authority = text[index + 3..].split(|c: char| c.is_whitespace() || "/?#<>".contains(c)).next();
            authority.is_some_and(|host| host.contains('@'))
        })
}

pub(crate) fn safe_draft(text: &str) -> Option<&str> {
    if text.len() > MAX_UTF8 || text.trim().is_empty() || text.encode_utf16().count() > MAX_UTF16
        || text.chars().any(hidden_character) || text.trim_start().starts_with('/') || text.contains("||") || text.contains("<@")
    {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("@everyone") || lower.contains("@here") || lower.contains("private key-----") || unsafe_link(&lower)
        || credential_assignment(&lower)
        || lower.split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-' | '.')).any(credential_token)
    {
        return None;
    }
    Some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_visible_text_and_applies_the_ordinary_utf16_composer_limit() {
        let message = " Élodie 👋\n\tMerci, https://example.invalid/a. ";
        assert_eq!(safe_draft(message), Some(message));
        assert!(safe_draft(&"あ".repeat(2_000)).is_some());
        assert!(safe_draft(&"🦊".repeat(1_000)).is_some());
        assert!(safe_draft(&"🦊".repeat(1_001)).is_none());
        assert!(safe_draft("\t\n ").is_none());
    }

    #[test]
    fn keeps_spoilers_notifying_mentions_unsafe_controls_and_commands_out_of_the_draft() {
        for text in ["||privé||", "incomplet ||texte", "@everyone", "@HeRe", "<@123>", "<@&123>", "<@!123>", "invisible\u{202e}", "NUL\0test", " \n /outil test"] {
            assert!(safe_draft(text).is_none());
        }
        assert!(safe_draft("Un lien vers <#123>").is_some());
    }

    #[test]
    fn filters_credential_like_text_and_signed_attachments() {
        for text in [
            "clé ghp_Ab3C4d5EAb3C4d5EAb3C4d5E", "mca1.ABC1234567890123456789012345678901234567890", "api_key = \"synthétique09\"",
            "Bearer fixture-credential", "-----BEGIN TEST PRIVATE KEY-----", "https://fixture:password@host.invalid/",
            "https://media.discordapp.net/ephemeral-attachments/1/2/example.txt", "https://cdn.discordapp.com/attachments/1/2/example.txt?signature=fixture",
            "AbCdEfAbCdEfAbCdEfAbCdEf.AbCdEf.AbCdEfAbCdEfAbCdEfAbCdEfAbCdEf",
        ] {
            assert!(safe_draft(text).is_none());
        }
    }

    #[test]
    fn accepts_one_explicit_click_only_for_the_menu_account_channel_and_message() {
        let alice = Selection::new(Some(1), Some(2), Some(2), Some(3));
        let other_message = Selection::new(Some(1), Some(2), Some(2), Some(4));
        let other_channel = Selection::new(Some(1), Some(4), Some(4), Some(3));
        let bob = Selection::new(Some(5), Some(2), Some(2), Some(3));
        let mut menu = Menu::default();
        assert!(!menu.press(alice));
        for different in [bob, other_message, other_channel, None] {
            assert!(menu.show(alice));
            assert!(!menu.press(different));
            assert!(!menu.press(alice));
        }
        assert!(menu.show(alice));
        assert!(menu.press(alice));
        assert!(!menu.press(alice));
        assert!(Selection::new(None, Some(2), Some(2), Some(3)).is_none());
        assert!(Selection::new(Some(0), Some(2), Some(2), Some(3)).is_none());
        assert!(Selection::new(Some(1), Some(2), Some(8), Some(3)).is_none());
        assert!(Selection::new(Some(1), Some(2), Some(2), Some(0)).is_none());
    }

    #[test]
    fn invalidates_a_pending_menu_after_switching_away_and_back() {
        let alice = Selection::new(Some(1), Some(2), Some(2), Some(3));
        let bob = Selection::new(Some(5), Some(2), Some(2), Some(3));
        let mut menu = Menu::default();
        assert!(menu.show(alice));
        menu.switched(5);
        assert!(!menu.show(alice));
        assert!(menu.show(bob));
        menu.switched(1);
        assert!(!menu.press(alice));
        assert!(menu.show(alice));
        assert!(menu.press(alice));
    }
}
