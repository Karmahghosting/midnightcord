/* SPDX-License-Identifier: GPL-3.0-or-later */

use serde::Deserialize;

pub const MAX_INPUT: usize = 2048;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Phrase {
    pub text: String,
    pub voice: String,
    pub rate: i32,
    pub volume: u8,
}

pub fn safe_text(text: &str, max_chars: usize) -> bool {
    !text.trim().is_empty()
        && text.encode_utf16().count() <= max_chars
        && text.chars().all(|c| {
            c.is_alphanumeric() || matches!(c, ' ' | '\'' | '’' | '-' | '_' | ',' | '!' | '?')
        })
}

impl Phrase {
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        if bytes.is_empty() || bytes.len() > MAX_INPUT {
            return None;
        }
        let phrase: Self = serde_json::from_slice(bytes).ok()?;
        if !(-10..=10).contains(&phrase.rate) || phrase.volume > 100 || !safe_text(&phrase.text, 220) {
            return None;
        }
        if phrase.voice != "default"
            && (phrase.voice.len() != 16 || !phrase.voice.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')))
        {
            return None;
        }
        Some(phrase)
    }
}

/// A stable, local identifier. The source registry token is never exposed to a plugin.
pub fn voice_key(token: &str) -> String {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in token.bytes() {
        hash ^= u64::from(byte.to_ascii_lowercase());
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

pub fn installed_voice_key(path: &str) -> Option<String> {
    const PREFIXES: [&str; 2] = [
        r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech\Voices\Tokens\",
        r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech_OneCore\Voices\Tokens\",
    ];
    let name = PREFIXES.iter().find_map(|prefix| {
        let (actual, name) = path.split_at_checked(prefix.len())?;
        actual.eq_ignore_ascii_case(prefix).then_some(name)
    })?;
    if name.is_empty() || name.len() > 128 || name.contains("..")
        || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return None;
    }
    Some(voice_key(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_plain_bounded_speech_and_known_setting_shapes() {
        let data = json!({"text":"Chloé a rejoint l’appel", "voice": "default", "rate": 2, "volume": 80});
        let phrase = Phrase::parse(&serde_json::to_vec(&data).unwrap()).unwrap();
        assert_eq!(phrase.text, "Chloé a rejoint l’appel");
        assert_eq!(phrase.voice, "default");
        assert_eq!(phrase.rate, 2);
        assert_eq!(phrase.volume, 80);
    }

    #[test]
    fn rejects_markup_urls_controls_and_unknown_keys() {
        for text in ["<voice name='test'>bonjour</voice>", "www.example.com", "https://example.test", "bonjour\0", "go\u{202e}now"] {
            let data = json!({"text": text, "voice":"default", "rate":0, "volume":100});
            assert!(Phrase::parse(&serde_json::to_vec(&data).unwrap()).is_none());
        }
        let data = json!({"text":"Bonjour", "voice":"default", "rate":0, "volume":100, "flags":1});
        assert!(Phrase::parse(&serde_json::to_vec(&data).unwrap()).is_none());
        let data = json!({"text":"Bonjour", "voice":"http://example.test", "rate":0, "volume":100});
        assert!(Phrase::parse(&serde_json::to_vec(&data).unwrap()).is_none());
        assert!(Phrase::parse(&vec![0; MAX_INPUT + 1]).is_none());
    }

    #[test]
    fn keeps_stock_sapi_versioned_voice_tokens_without_accepting_arbitrary_registrations() {
        assert!(installed_voice_key(r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech\Voices\Tokens\TTS_MS_EN-US_DAVID_11.0").is_some());
        assert!(installed_voice_key(r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech_OneCore\Voices\Tokens\MSTTS_V110_frFR_Hortense").is_some());
        assert!(installed_voice_key(r"HKEY_CURRENT_USER\Voice\Test").is_none());
        assert!(installed_voice_key(r"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech\Voices\Tokens\A\B").is_none());
    }

    #[test]
    fn maps_voice_tokens_without_returning_registry_paths() {
        let a = voice_key("Microsoft\\Speech\\Voice A");
        assert_eq!(a.len(), 16);
        assert_eq!(a, voice_key("MICROSOFT\\SPEECH\\VOICE A"));
        assert_ne!(a, voice_key("Microsoft\\Speech\\Voice B"));
    }
}
