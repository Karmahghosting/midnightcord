/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) struct PendingNotice<T> {
    sequence: u64,
    pending: Option<(u64, Option<u64>, T)>,
}

impl<T> Default for PendingNotice<T> {
    fn default() -> Self {
        Self { sequence: 0, pending: None }
    }
}

impl<T> PendingNotice<T> {
    pub(crate) fn enqueue(&mut self, account: Option<u64>, notice: T) -> Option<u64> {
        if self.pending.as_ref().is_some_and(|(_, owner, _)| *owner == account) {
            return None;
        }
        self.sequence = self.sequence.checked_add(1)?;
        self.pending = Some((self.sequence, account, notice));
        Some(self.sequence)
    }

    pub(crate) fn take(&mut self, ticket: u64, account: Option<u64>) -> Option<T> {
        if self.pending.as_ref()?.0 != ticket {
            return None;
        }
        let (_, owner, notice) = self.pending.take()?;
        (owner == account).then_some(notice)
    }

    pub(crate) fn invalidate(&mut self) {
        self.pending = None;
    }
}
