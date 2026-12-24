/* SPDX-License-Identifier: GPL-3.0-or-later */

const MIN_ID: u64 = 10_000_000_000_000_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DraftScope {
    pub account: u64,
    channel: Option<u64>,
    guild: Option<u64>,
}

impl DraftScope {
    pub fn new(account: u64, channel: Option<u64>, guild: Option<u64>) -> Option<Self> {
        if account < MIN_ID || channel.is_some_and(|id| id < MIN_ID) || guild.is_some_and(|id| id < MIN_ID) {
            return None;
        }
        Some(Self { account, channel, guild })
    }

    pub fn can_insert(self) -> bool { self.channel.is_some() }

    pub fn accepts(self, event: Option<Self>, current: Option<Self>) -> bool {
        event == Some(self) && current == Some(self)
    }
}

#[derive(Default)]
pub struct Session {
    paused: Option<(u64, bool)>,
}

impl Session {
    pub fn paused(&self, account: u64, active_at_start: bool) -> bool {
        self.paused.filter(|&(owner, _)| owner == account).map_or(!active_at_start, |(_, paused)| paused)
    }

    pub fn set(&mut self, account: u64, paused: bool) { self.paused = Some((account, paused)); }

    pub fn clear(&mut self) { self.paused = None; }
}

fn is_signature_text(text: &str, limit: usize) -> bool {
    text.encode_utf16().take(limit + 1).count() <= limit
        && !text.chars().any(|ch| ch.is_control() && !matches!(ch, '\r' | '\n' | '\t'))
}

pub fn signature(header: &str, body: &str) -> Option<String> {
    if body.trim().is_empty() || !is_signature_text(body, 256) || !is_signature_text(header, 32) {
        return None;
    }
    if header.is_empty() { Some(body.to_owned()) } else { Some(format!("{header} {body}")) }
}

pub fn append(text: &str, signature: &str) -> Option<String> {
    // Securecord envelopes must remain intact, just as in the JS sending pipeline.
    let envelope = text.trim();
    if (envelope.starts_with("SC:") && envelope.ends_with(":SC"))
        || (envelope.starts_with("🔒SECURE:") && envelope.ends_with(":ENDSECURE")) {
        return None;
    }
    if text.trim().is_empty() || signature.trim().is_empty() || text == signature
        || text.strip_suffix(signature).is_some_and(|s| s.ends_with('\n'))
        || text.encode_utf16().take(2001).count() + 1 + signature.encode_utf16().count() > 2000 {
        return None;
    }
    Some(format!("{text}\n{signature}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_signature_is_idempotent_and_counts_utf16() {
        let body = "> Bonsoir\n🌙";
        assert_eq!(append("Salut", body).as_deref(), Some("Salut\n> Bonsoir\n🌙"));
        assert_eq!(append("Salut\n> Bonsoir\n🌙", body), None);
        assert_eq!(append(body, body), None);
        assert_eq!(append("SC:payload:SC", body), None);
        assert_eq!(append(" 🔒SECURE:payload:ENDSECURE ", body), None);
        assert_eq!(append(" \n", body), None);
        assert!(append(&"🌙".repeat(999), "x").is_some());
        assert!(append(&"🌙".repeat(999), "🌙").is_none());
    }

    #[test]
    fn preserves_the_classic_prefix_and_optional_multiline_body() {
        assert_eq!(signature(">", "Midnightcord\navec un chat").as_deref(), Some("> Midnightcord\navec un chat"));
        assert_eq!(signature("", "Nom").as_deref(), Some("Nom"));
        assert_eq!(signature("—", "🐈").as_deref(), Some("— 🐈"));
        assert_eq!(signature("——", " \t "), None);
        assert_eq!(signature(">", "x\0y"), None);
        assert_eq!(signature(">", &"🐈".repeat(129)), None);
        assert!(signature(">", &"🐈".repeat(128)).is_some());
        assert_eq!(signature(&"x".repeat(33), "Nom"), None);
    }

    #[test]
    fn the_preview_requires_the_same_click_context_and_foreground_account() {
        let account = MIN_ID + 1;
        let channel = MIN_ID + 2;
        let scope = DraftScope::new(account, Some(channel), None).unwrap();
        let another = DraftScope::new(account + 1, Some(channel), None);
        let other_channel = DraftScope::new(account, Some(channel + 1), None);
        let other_guild = DraftScope::new(account, Some(channel), Some(channel + 2));
        assert!(scope.can_insert());
        assert!(scope.accepts(Some(scope), Some(scope)));
        assert!(!scope.accepts(Some(scope), another));
        assert!(!scope.accepts(other_channel, Some(scope)));
        assert!(!scope.accepts(other_guild, Some(scope)));
        assert!(!scope.accepts(None, Some(scope)));
        assert!(!DraftScope::new(account, None, None).unwrap().can_insert());
        assert!(DraftScope::new(0, Some(channel), None).is_none());
    }

    #[test]
    fn a_session_pause_is_bound_to_its_account_and_can_be_reset() {
        let mut state = Session::default();
        assert!(!state.paused(1, true));
        assert!(state.paused(1, false));
        state.set(1, true);
        assert!(state.paused(1, true));
        assert!(!state.paused(2, true));
        state.set(1, false);
        assert!(!state.paused(1, false));
        state.clear();
        assert!(state.paused(1, false));
    }
}
