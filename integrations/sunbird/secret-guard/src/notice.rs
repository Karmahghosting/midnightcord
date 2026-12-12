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

#[derive(Default)]
pub(crate) struct PendingNotice {
    sequence: u64,
    pending: Option<(u64, Option<u64>, Notice)>,
}

impl PendingNotice {
    pub(crate) fn enqueue(&mut self, account: Option<u64>, notice: Notice) -> Option<u64> {
        if self.pending.is_some_and(|(_, owner, _)| owner == account) {
            return None;
        }
        self.sequence = self.sequence.checked_add(1)?;
        self.pending = Some((self.sequence, account, notice));
        Some(self.sequence)
    }

    pub(crate) fn take(&mut self, ticket: u64, account: Option<u64>) -> Option<Notice> {
        let (current, owner, notice) = self.pending?;
        if current != ticket { return None; }
        self.invalidate();
        (owner == account).then_some(notice)
    }

    pub(crate) fn invalidate(&mut self) {
        self.pending = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
