/* SPDX-License-Identifier: GPL-3.0-or-later */

const RECOGNIZERS: &str = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech\\Recognizers\\Tokens\\";
const MAX_TRANSCRIPT: usize = 1800;

pub(crate) fn desktop_locale(token: &str) -> Option<u16> {
    let (prefix, token) = token.split_at_checked(RECOGNIZERS.len())?;
    if !prefix.eq_ignore_ascii_case(RECOGNIZERS) { return None; }
    let mut parts = token.split('-');
    let [Some(vendor), Some(locale), Some(version), Some(tier), None] = [
        parts.next(), parts.next(), parts.next(), parts.next(), parts.next(),
    ] else { return None; };
    if !vendor.eq_ignore_ascii_case("MS") || version != "80" || !tier.eq_ignore_ascii_case("DESK")
        || locale.is_empty() || locale.len() > 5 || !locale.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    locale.parse().ok().filter(|locale| *locale != 0)
}

pub(crate) fn language(input: &[u8]) -> Option<Option<u16>> {
    Some(match input {
        b"auto" => None,
        b"fr" => Some(1036),
        b"en-us" => Some(1033),
        b"en-gb" => Some(2057),
        b"de" => Some(1031),
        b"es" => Some(3082),
        b"it" => Some(1040),
        b"ja" => Some(1041),
        b"zh-cn" => Some(2052),
        b"zh-tw" => Some(1028),
        _ => return None,
    })
}

#[derive(Default)]
pub(crate) struct Transcript {
    value: String,
    units: usize,
}

impl Transcript {
    pub(crate) fn append(&mut self, phrase: &str) {
        let phrase = phrase.trim();
        let mut last_space = true;
        if !self.value.is_empty() && self.units < MAX_TRANSCRIPT {
            self.value.push(' ');
            self.units += 1;
        }
        for character in phrase.chars() {
            if matches!(character, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { continue; }
            if character.is_whitespace() {
                if last_space { continue; }
                if self.units == MAX_TRANSCRIPT { break; }
                self.value.push(' ');
                self.units += 1;
                last_space = true;
                continue;
            }
            if character.is_control() { continue; }
            if self.units + character.len_utf16() > MAX_TRANSCRIPT { break; }
            self.value.push(character);
            self.units += character.len_utf16();
            last_space = false;
        }
        let trimmed = self.value.trim_end().len();
        self.units -= self.value.len() - trimmed;
        self.value.truncate(trimmed);
    }

    pub(crate) fn finish(self) -> Option<String> { (!self.value.is_empty()).then_some(self.value) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_recognition_to_the_installed_microsoft_desktop_token_family() {
        assert_eq!(desktop_locale(&format!("{RECOGNIZERS}MS-1036-80-DESK")), Some(1036));
        assert!(desktop_locale(&format!("{RECOGNIZERS}MS-1036-110-WINMO-DNN")).is_none());
        assert!(desktop_locale(&format!("{RECOGNIZERS}Other-1036-80-DESK")).is_none());
        assert!(desktop_locale("HKCU\\SOFTWARE\\Microsoft\\Speech\\Recognizers\\Tokens\\MS-1036-80-DESK").is_none());
        assert_eq!(language(b"auto"), Some(None));
        assert_eq!(language(b"fr"), Some(Some(1036)));
        assert_eq!(language(b"fr\0"), None);
    }

    #[test]
    fn keeps_only_bounded_plain_text_without_splitting_surrogate_pairs() {
        let mut text = Transcript::default();
        text.append("  Bonjour,\n  comment ça va ? ");
        text.append("\u{202e}\0Très bien.");
        assert_eq!(text.finish().as_deref(), Some("Bonjour, comment ça va ? Très bien."));
        let mut text = Transcript::default();
        text.append(&"x".repeat(MAX_TRANSCRIPT - 1));
        text.append("🌙");
        assert_eq!(text.finish().unwrap().encode_utf16().count(), MAX_TRANSCRIPT - 1);
        assert!(Transcript::default().finish().is_none());
    }
}
