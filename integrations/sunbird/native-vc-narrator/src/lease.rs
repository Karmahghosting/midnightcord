/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::{num::NonZeroU64, time::{Duration, Instant}};

const IDLE_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Owner {
    Legacy,
    Ticket(NonZeroU64),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Mode {
    Legacy,
    Call,
    Preview,
}

struct Active {
    owner: Owner,
    mode: Mode,
    contact: Instant,
    spoke: bool,
}

pub(super) struct Lease {
    loads: u32,
    serial: u64,
    active: Option<Active>,
}

impl Lease {
    pub(super) const fn new() -> Self {
        Self { loads: 0, serial: 0, active: None }
    }

    pub(super) fn loaded(&mut self) -> bool {
        let Some(loads) = self.loads.checked_add(1) else { return false; };
        self.loads = loads;
        true
    }

    pub(super) fn unloaded_last(&mut self) -> bool {
        let Some(loads) = self.loads.checked_sub(1) else { return false; };
        self.loads = loads;
        loads == 0
    }

    pub(super) fn claim(&mut self, mode: Mode, now: Instant) -> Result<Owner, &'static str> {
        if self.loads == 0 { return Err("unavailable"); }
        if self.active.is_some() { return Err("occupied"); }
        let owner = if mode == Mode::Legacy {
            Owner::Legacy
        } else {
            let ticket = self.serial.checked_add(1).and_then(NonZeroU64::new).ok_or("unavailable")?;
            self.serial = ticket.get();
            Owner::Ticket(ticket)
        };
        self.active = Some(Active { owner, mode, contact: now, spoke: false });
        Ok(owner)
    }

    pub(super) fn owns(&self, owner: Owner) -> bool {
        self.active.as_ref().is_some_and(|active| active.owner == owner)
    }

    pub(super) fn touch(&mut self, owner: Owner, now: Instant) -> bool {
        if self.loads == 0 { return false; }
        let Some(active) = self.active.as_mut().filter(|active| active.owner == owner) else { return false; };
        active.contact = now;
        true
    }

    pub(super) fn spoke(&mut self) {
        if let Some(active) = &mut self.active { active.spoke = true; }
    }

    pub(super) fn played_preview(&self) -> bool {
        self.active.as_ref().is_some_and(|active| active.mode == Mode::Preview && active.spoke)
    }

    pub(super) fn expired(&self, now: Instant) -> bool {
        self.active.as_ref().is_some_and(|active| now.saturating_duration_since(active.contact) >= IDLE_TIMEOUT)
    }

    pub(super) fn forget(&mut self) {
        self.active = None;
    }
}

pub(super) fn parse_ticket(bytes: &[u8]) -> Option<Owner> {
    if bytes.len() != 16
        || !bytes.iter().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let value = u64::from_str_radix(std::str::from_utf8(bytes).ok()?, 16).ok()?;
    NonZeroU64::new(value).map(Owner::Ticket)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::{Arc, Barrier, Mutex}, thread};

    #[test]
    fn simultaneous_claims_produce_one_owner_and_release_transfers_to_a_new_ticket() {
        let gate = Arc::new(Mutex::new(Lease::new()));
        assert!(gate.lock().unwrap().loaded());
        assert!(gate.lock().unwrap().loaded());
        let barrier = Arc::new(Barrier::new(2));
        let contenders = [0, 1].map(|_| {
            let (gate, barrier) = (Arc::clone(&gate), Arc::clone(&barrier));
            thread::spawn(move || {
                barrier.wait();
                gate.lock().unwrap().claim(Mode::Call, Instant::now())
            })
        });
        let outcomes = contenders.map(|contender| contender.join().unwrap());
        assert_eq!(outcomes.iter().filter(|outcome| **outcome == Err("occupied")).count(), 1);
        let first = outcomes.into_iter().find_map(Result::ok).unwrap();
        let mut gate = gate.lock().unwrap();
        assert!(gate.owns(first));
        assert!(!gate.unloaded_last());
        assert!(gate.owns(first));
        gate.forget();
        let second = gate.claim(Mode::Call, Instant::now()).unwrap();
        assert_ne!(first, second);
        assert!(!gate.touch(first, Instant::now()));
        assert!(gate.owns(second));
    }

    #[test]
    fn legacy_and_preview_state_is_distinct_and_checks_the_lease_deadline() {
        let mut gate = Lease::new();
        assert!(gate.loaded());
        let at = Instant::now();
        let preview = gate.claim(Mode::Preview, at).unwrap();
        assert!(!gate.played_preview());
        gate.spoke();
        assert!(gate.played_preview());
        assert_eq!(gate.claim(Mode::Legacy, at), Err("occupied"));
        assert!(gate.touch(preview, at + IDLE_TIMEOUT / 2));
        assert!(!gate.expired(at + IDLE_TIMEOUT));
        assert!(gate.expired(at + IDLE_TIMEOUT + IDLE_TIMEOUT / 2));
        gate.forget();
        assert_eq!(gate.claim(Mode::Legacy, at), Ok(Owner::Legacy));
        assert!(!gate.played_preview());
    }

    #[test]
    fn tickets_are_nonzero_canonical_fixed_width_lowercase_hex() {
        assert_eq!(parse_ticket(b"000000000000001a"), NonZeroU64::new(26).map(Owner::Ticket));
        for invalid in [b"".as_slice(), b"0000000000000000", b"000000000000001A", b"000000000000001ag", b"1a"] {
            assert_eq!(parse_ticket(invalid), None);
        }
    }
}
