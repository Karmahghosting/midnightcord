/*
 * Midnightcord port of the SecretGuard detector.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use base64::{Engine as _, alphabet, engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig}};
use regex::Regex;

pub(crate) const MAX_TEXT_LENGTH: usize = 32_000;

const DISCORD_TOKEN: &str = r"(?-u:\b)([A-Za-z0-9_-]{20,40})\.[A-Za-z0-9_-]{6,8}\.[A-Za-z0-9_-]{25,110}(?-u:\b)";
const MFA_TOKEN: &str = r"(?-u:\b)mfa\.[A-Za-z0-9_-]{60,110}(?-u:\b)";
const API_KEY: &str = r"(?-u:\b)(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{40,255}|glpat-[A-Za-z0-9_-]{20,255}|npm_[A-Za-z0-9]{30,100}|hf_[A-Za-z0-9]{20,100}|gsk_[A-Za-z0-9]{30,255}|sk_(?:live|test)_[A-Za-z0-9]{16,200}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,255}|xox[baprs]-[A-Za-z0-9-]{20,200}|AIza[A-Za-z0-9_-]{30,50})(?-u:\b)";
const PRIVATE_KEY: &str = r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----[\t \r\n]*";
const ASSIGNMENT: &str = r#"(?-u:\b)(?i-u:api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|pwd|token|secret)["']?[ \t]{0,12}[=:][ \t]{0,12}["']?([^\s"'\x60;<>]{10,512})"#;
const CREDENTIAL_URL: &str = r"(?-u:\b)(?i-u:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://([^\s/@:]{1,128}):([^\s/@]{8,256})@[^\s/?#]{1,253}";
const PLACEHOLDER: &str = r"(?i-u:^(?:\$\{|\{\{|\$[A-Z_]|process\.env\.|os\.environ|env\.|getenv\(|<)|(?:your[_-]?(?:api[_-]?)?(?:key|token|secret|password)|placeholder|redacted|changeme|replace[_-]?me|example[_-]?(?:key|token|secret|password)|dummy[_-]?(?:key|token|secret|password)))";
const IGNORED_VALUE: &str = r"^(?:https?://|[a-z]+\(\))";
const ID_CODEC: GeneralPurpose = GeneralPurpose::new(&alphabet::URL_SAFE,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true));

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Inspection {
    Clean,
    TooLong,
    Discord,
    ApiKey,
    PrivateKey,
    Assignment,
    CredentialUrl,
}

pub(crate) struct Detector {
    discord: Regex,
    mfa: Regex,
    api: Regex,
    private: Regex,
    assignment: Regex,
    credential_url: Regex,
    placeholder: Regex,
    ignored_value: Regex,
}

impl Detector {
    pub(crate) fn new() -> Result<Self, regex::Error> {
        Ok(Self {
            discord: Regex::new(DISCORD_TOKEN)?,
            mfa: Regex::new(MFA_TOKEN)?,
            api: Regex::new(API_KEY)?,
            private: Regex::new(PRIVATE_KEY)?,
            assignment: Regex::new(ASSIGNMENT)?,
            credential_url: Regex::new(CREDENTIAL_URL)?,
            placeholder: Regex::new(PLACEHOLDER)?,
            ignored_value: Regex::new(IGNORED_VALUE)?,
        })
    }

    pub(crate) fn inspect(&self, text: &str) -> Inspection {
        if text.encode_utf16().take(MAX_TEXT_LENGTH + 1).count() > MAX_TEXT_LENGTH {
            return Inspection::TooLong;
        }
        if self.discord.captures_iter(text).any(|found| discord_id(&found[1]) && self.plausible(&found[0]))
            || self.mfa.find_iter(text).any(|found| self.plausible(&found.as_str()[4..]))
        {
            return Inspection::Discord;
        }
        if self.api.find_iter(text).any(|found| self.plausible(found.as_str())) {
            return Inspection::ApiKey;
        }
        if self.private.find_iter(text).any(|header| has_private_key_body(&text[header.end()..])) {
            return Inspection::PrivateKey;
        }
        if self.assignment.captures_iter(text).any(|found| self.assignment_value(&found[1])) {
            return Inspection::Assignment;
        }
        if self.credential_url.captures_iter(text).any(|found| self.plausible(&found[2])) {
            return Inspection::CredentialUrl;
        }
        Inspection::Clean
    }

    fn plausible(&self, value: &str) -> bool {
        let value = value.trim_end_matches([',', ']', '}']);
        if value.encode_utf16().take(10).count() < 10 || self.placeholder.is_match(value) {
            return false;
        }
        let mut distinct = ['\0'; 6];
        let mut count = 0;
        for character in value.chars() {
            if !distinct[..count].contains(&character) {
                distinct[count] = character;
                count += 1;
                if count == distinct.len() {
                    // The detector also ignores placeholder runs made from these symbols.
                    return !value.bytes().all(|byte| matches!(byte, b'.' | b'*' | b'x' | b'X' | b'_' | b'#' | b'-'));
                }
            }
        }
        false
    }

    fn assignment_value(&self, value: &str) -> bool {
        self.plausible(value) && !self.ignored_value.is_match(value)
            && (value.encode_utf16().take(20).count() == 20
                || value.bytes().any(|byte| byte.is_ascii_alphabetic())
                    && value.bytes().any(|byte| byte.is_ascii_digit() || b"+/=_!@#$%^&*()-".contains(&byte)))
    }
}

fn discord_id(segment: &str) -> bool {
    let mut buffer = [0; 32];
    let matches = ID_CODEC.decode_slice(segment, &mut buffer).is_ok_and(|written| {
        (16..=22).contains(&written) && buffer[..written].iter().all(u8::is_ascii_digit)
    });
    buffer.fill(0);
    matches
}

fn has_private_key_body(body: &str) -> bool {
    body.bytes().take(1024)
        .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'+' | b'/' | b'=' | b'\r' | b'\n'))
        .filter(|byte| !matches!(*byte, b'\r' | b'\n')).take(32).count() == 32
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY";

    #[test]
    fn recognizes_classic_categories_with_synthetic_text() {
        let detector = Detector::new().unwrap();
        let user = ID_CODEC.encode("123456789012345678");
        for (text, expected) in [
            (format!("avant {user}.AbC123.{FIXTURE} après"), Inspection::Discord),
            (format!("mfa.{}", FIXTURE.repeat(2)), Inspection::Discord),
            (format!("ghp_{FIXTURE}"), Inspection::ApiKey),
            (format!("-----BEGIN PRIVATE KEY-----\n{FIXTURE}"), Inspection::PrivateKey),
            (format!("password='{FIXTURE}'"), Inspection::Assignment),
            (format!("https://test:{FIXTURE}@example.invalid/path"), Inspection::CredentialUrl),
        ] {
            assert_eq!(detector.inspect(&text), expected);
        }
    }

    #[test]
    fn ordinary_placeholders_descriptions_and_fake_discord_ids_do_not_match() {
        let detector = Detector::new().unwrap();
        let not_an_id = ID_CODEC.encode("made-up-name-not-a-user");
        for text in [
            "Merci pour ton aide !".to_owned(),
            "api_key=process.env.MY_API_KEY".to_owned(),
            "password=your-example-password".to_owned(),
            "token=..**xxXX__##--".to_owned(),
            "-----BEGIN PRIVATE KEY-----\nshort".to_owned(),
            "token=https://example.invalid/demo".to_owned(),
            format!("{not_an_id}.AbC123.{FIXTURE}"),
        ] {
            assert_eq!(detector.inspect(&text), Inspection::Clean);
        }
    }

    #[test]
    fn limits_utf16_without_requiring_browser_codecs() {
        let detector = Detector::new().unwrap();
        assert_eq!(detector.inspect(&"a".repeat(MAX_TEXT_LENGTH)), Inspection::Clean);
        assert_eq!(detector.inspect(&"💬".repeat(MAX_TEXT_LENGTH / 2)), Inspection::Clean);
        assert_eq!(detector.inspect(&"💬".repeat(MAX_TEXT_LENGTH / 2 + 1)), Inspection::TooLong);
    }
}
