/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::detector::Inspection;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Notice {
    Sensitive,
    TooLong,
}

impl Notice {
    pub(crate) fn for_inspection(inspection: Inspection) -> Option<Self> {
        match inspection {
            Inspection::Clean => None,
            Inspection::TooLong => Some(Self::TooLong),
            Inspection::Discord | Inspection::ApiKey | Inspection::PrivateKey
            | Inspection::Assignment | Inspection::CredentialUrl => Some(Self::Sensitive),
        }
    }

    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Sensitive => "SecretGuard a bloqué cet envoi. Retire les informations sensibles avant de réessayer.",
            Self::TooLong => "SecretGuard a bloqué cet envoi. Le texte dépasse la limite de vérification.",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pending_notice::PendingNotice;

    #[test]
    fn blocking_reasons_only_produce_generic_local_messages() {
        assert_eq!(Notice::for_inspection(Inspection::Clean), None);
        assert_eq!(Notice::for_inspection(Inspection::TooLong), Some(Notice::TooLong));
        let expected = Notice::Sensitive.message();
        for inspection in [Inspection::Discord, Inspection::ApiKey, Inspection::PrivateKey, Inspection::Assignment, Inspection::CredentialUrl] {
            assert_eq!(Notice::for_inspection(inspection).unwrap().message(), expected);
        }
    }

    #[test]
    fn coalesces_notices_and_rejects_stale_tickets_even_after_returning_to_the_same_account() {
        let mut pending = PendingNotice::default();
        let original = pending.enqueue(Some(1), Notice::Sensitive).unwrap();
        assert_eq!(pending.enqueue(Some(1), Notice::TooLong), None);
        assert_eq!(pending.take(original, Some(2)), None);
        let newer = pending.enqueue(Some(2), Notice::TooLong).unwrap();
        pending.invalidate();
        let fresh = pending.enqueue(Some(2), Notice::Sensitive).unwrap();
        assert_eq!(pending.take(newer, Some(2)), None);
        assert_eq!(pending.take(fresh, Some(2)), Some(Notice::Sensitive));
        assert_eq!(pending.take(fresh, Some(2)), None);
    }
}
