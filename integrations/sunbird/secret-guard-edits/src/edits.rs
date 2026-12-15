/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::detector::{Detector, Inspection};

pub(crate) const MESSAGE_ENDPOINT: &str = "message";

pub(crate) fn matches_edit(patch: bool, endpoint: Option<&str>, channel: Option<u64>, message: Option<u64>) -> bool {
    patch && endpoint == Some(MESSAGE_ENDPOINT)
        && channel.is_some_and(|id| id != 0) && message.is_some_and(|id| id != 0)
}

pub(crate) enum EditContent {
    Unreadable,
    Unchanged,
    Text(String),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum EditBlock {
    Unreadable,
    TooLong,
    Sensitive,
}

impl EditBlock {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Unreadable => "SecretGuard a bloqué une modification dont le texte n’a pas pu être vérifié.",
            Self::TooLong => "SecretGuard a bloqué la modification. Le texte dépasse la limite de vérification.",
            Self::Sensitive => "SecretGuard a bloqué la modification. Retire les informations sensibles avant de réessayer.",
        }
    }
}

pub(crate) fn inspect_edit(detector: &Detector, content: EditContent) -> Option<EditBlock> {
    match content {
        EditContent::Unreadable => Some(EditBlock::Unreadable),
        EditContent::Unchanged => None,
        EditContent::Text(text) => match detector.inspect(&text) {
            Inspection::Clean => None,
            Inspection::TooLong => Some(EditBlock::TooLong),
            _ => Some(EditBlock::Sensitive),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::detector::MAX_TEXT_LENGTH;

    #[test]
    fn only_a_patch_for_a_valid_single_message_reaches_the_inspector() {
        let channel = Some(123_456_789_012_345_678);
        let message = Some(234_567_890_123_456_789);
        assert!(matches_edit(true, Some("message"), channel, message));
        assert!(!matches_edit(false, Some("message"), channel, message));
        for other in [None, Some("messages"), Some("typing"), Some("reaction")] {
            assert!(!matches_edit(true, other, channel, message));
        }
        assert!(!matches_edit(true, Some("message"), None, message));
        assert!(!matches_edit(true, Some("message"), channel, None));
        assert!(!matches_edit(true, Some("message"), channel, Some(0)));
    }

    #[test]
    fn keeps_ordinary_and_attachment_only_edits_and_blocks_unverifiable_content() {
        let detector = Detector::new().unwrap();
        for ordinary in [EditContent::Unchanged, EditContent::Text(String::new()), EditContent::Text("Bonjour".into())] {
            assert_eq!(inspect_edit(&detector, ordinary), None);
        }
        assert_eq!(inspect_edit(&detector, EditContent::Unreadable), Some(EditBlock::Unreadable));
        let oversized = "🌙".repeat(MAX_TEXT_LENGTH / 2 + 1);
        assert_eq!(inspect_edit(&detector, EditContent::Text(oversized)), Some(EditBlock::TooLong));
    }

    #[test]
    fn a_sensitive_edit_produces_only_static_feedback() {
        let detector = Detector::new().unwrap();
        let synthetic = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU0vW1xY";
        let result = inspect_edit(&detector, EditContent::Text(format!("password={synthetic}")));
        assert_eq!(result, Some(EditBlock::Sensitive));
        assert!(!result.unwrap().message().contains(synthetic));
    }
}
