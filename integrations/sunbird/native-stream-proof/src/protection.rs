/*
 * Owns one captured top-level window and restores its previous affinity.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

pub type Window = usize;

const UNRESTRICTED: u32 = 0;
const MONITOR_ONLY: u32 = 1;
pub const EXCLUDE: u32 = 0x11;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Identity {
    pub pid: u32,
    pub thread: u32,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    Unsupported,
    Unavailable,
    AlreadyProtected,
    Busy,
    Changed,
    Failed,
    Active,
    Restored,
    Cancelled,
    RestoreFailed,
    Stale,
}

impl Status {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unsupported => "unsupported",
            Self::Unavailable => "unavailable",
            Self::AlreadyProtected => "already_protected",
            Self::Busy => "busy",
            Self::Changed => "changed",
            Self::Failed => "failed",
            Self::Active => "active",
            Self::Restored => "restored",
            Self::Cancelled => "cancelled",
            Self::RestoreFailed => "restore_failed",
            Self::Stale => "stale",
        }
    }
}

pub trait Desktop {
    fn supports_exclusion(&self) -> bool;
    fn foreground(&self) -> Option<Window>;
    fn current_pid(&self) -> u32;
    fn identity(&self, window: Window) -> Option<Identity>;
    fn marker(&self, window: Window) -> usize;
    fn add_marker(&mut self, window: Window, marker: usize) -> bool;
    fn remove_marker(&mut self, window: Window, marker: usize);
    fn affinity(&self, window: Window) -> Option<u32>;
    fn set_affinity(&mut self, window: Window, marker: usize, affinity: u32, at_front: bool) -> bool;
}

pub struct WindowLease {
    window: Window,
    identity: Identity,
    marker: usize,
    original: u32,
    applied: bool,
}

impl WindowLease {
    pub fn prepare(desktop: &mut impl Desktop, marker: usize) -> Result<Self, Status> {
        if !desktop.supports_exclusion() {
            return Err(Status::Unsupported);
        }
        let window = desktop.foreground().ok_or(Status::Unavailable)?;
        let identity = desktop.identity(window)
            .filter(|identity| identity.pid == desktop.current_pid() && identity.thread != 0)
            .ok_or(Status::Unavailable)?;
        let original = match desktop.affinity(window) {
            Some(original @ (UNRESTRICTED | MONITOR_ONLY)) => original,
            Some(EXCLUDE) => return Err(Status::AlreadyProtected),
            _ => return Err(Status::Unavailable),
        };
        if marker == 0 || desktop.marker(window) != 0 {
            return Err(Status::Busy);
        }
        if desktop.foreground() != Some(window) || desktop.identity(window) != Some(identity)
            || !desktop.add_marker(window, marker) {
            return Err(Status::Changed);
        }
        Ok(Self { window, identity, marker, original, applied: false })
    }

    pub const fn marker(&self) -> usize {
        self.marker
    }

    fn owns(&self, desktop: &impl Desktop) -> bool {
        desktop.current_pid() == self.identity.pid && desktop.identity(self.window) == Some(self.identity)
            && desktop.marker(self.window) == self.marker
    }

    fn clear(&self, desktop: &mut impl Desktop) {
        if self.owns(desktop) {
            desktop.remove_marker(self.window, self.marker);
        }
    }

    pub fn apply(&mut self, desktop: &mut impl Desktop) -> Status {
        if self.applied {
            return Status::Busy;
        }
        if desktop.foreground() != Some(self.window) || !self.owns(desktop)
            || desktop.affinity(self.window) != Some(self.original) {
            self.clear(desktop);
            return Status::Changed;
        }
        // Recheck the exact visible target immediately before requesting the Win32 write.
        if desktop.foreground() != Some(self.window) || !self.owns(desktop) {
            self.clear(desktop);
            return Status::Changed;
        }
        if !desktop.set_affinity(self.window, self.marker, EXCLUDE, true) {
            self.clear(desktop);
            return Status::Failed;
        }
        self.applied = true;
        if self.owns(desktop) && desktop.affinity(self.window) == Some(EXCLUDE) {
            return Status::Active;
        }
        match self.restore(desktop) {
            Status::RestoreFailed => Status::RestoreFailed,
            Status::Changed => Status::Changed,
            _ => Status::Failed,
        }
    }

    pub fn restore(&mut self, desktop: &mut impl Desktop) -> Status {
        if !self.owns(desktop) {
            return Status::Changed;
        }
        if !self.applied {
            self.clear(desktop);
            return Status::Cancelled;
        }
        let Some(current) = desktop.affinity(self.window) else {
            return Status::RestoreFailed;
        };
        if current == self.original {
            self.clear(desktop);
            return Status::Restored;
        }
        if current != EXCLUDE || !self.owns(desktop) {
            self.clear(desktop);
            return Status::Changed;
        }
        if !desktop.set_affinity(self.window, self.marker, self.original, false)
            || !self.owns(desktop)
            || desktop.affinity(self.window) != Some(self.original) {
            return Status::RestoreFailed;
        }
        self.clear(desktop);
        Status::Restored
    }

    pub fn unload(mut self, desktop: &mut impl Desktop) {
        self.restore(desktop);
        self.clear(desktop);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, collections::BTreeMap};

    const PID: u32 = 7;

    #[derive(Clone, Copy)]
    struct MockWindow {
        identity: Identity,
        marker: usize,
        affinity: Option<u32>,
    }

    struct Fake {
        supported: bool,
        foreground: Cell<Window>,
        windows: BTreeMap<Window, MockWindow>,
        changes: Vec<(Window, u32)>,
        fail_set: bool,
    }

    impl Fake {
        fn new(affinity: Option<u32>) -> Self {
            Self {
                supported: true,
                foreground: Cell::new(1),
                windows: [(1, MockWindow { identity: Identity { pid: PID, thread: 41 }, marker: 0, affinity }),
                    (2, MockWindow { identity: Identity { pid: PID, thread: 41 }, marker: 0, affinity: Some(0) }),
                    (3, MockWindow { identity: Identity { pid: 8, thread: 42 }, marker: 0, affinity: Some(0) })].into(),
                changes: Vec::new(),
                fail_set: false,
            }
        }
    }

    impl Desktop for Fake {
        fn supports_exclusion(&self) -> bool { self.supported }
        fn foreground(&self) -> Option<Window> { Some(self.foreground.get()) }
        fn current_pid(&self) -> u32 { PID }
        fn identity(&self, window: Window) -> Option<Identity> {
            self.windows.get(&window).map(|view| view.identity)
        }
        fn marker(&self, window: Window) -> usize {
            self.windows.get(&window).map_or(0, |view| view.marker)
        }
        fn add_marker(&mut self, window: Window, marker: usize) -> bool {
            let Some(view) = self.windows.get_mut(&window).filter(|view| view.marker == 0) else { return false };
            view.marker = marker;
            true
        }
        fn remove_marker(&mut self, window: Window, marker: usize) {
            if let Some(view) = self.windows.get_mut(&window).filter(|view| view.marker == marker) {
                view.marker = 0;
            }
        }
        fn affinity(&self, window: Window) -> Option<u32> {
            self.windows.get(&window)?.affinity
        }
        fn set_affinity(&mut self, window: Window, marker: usize, affinity: u32, at_front: bool) -> bool {
            if at_front && self.foreground() != Some(window) {
                return false;
            }
            let Some(view) = self.windows.get_mut(&window).filter(|view| view.marker == marker && view.identity.pid == PID)
            else { return false };
            if self.fail_set {
                return false;
            }
            view.affinity = Some(affinity);
            self.changes.push((window, affinity));
            true
        }
    }

    #[test]
    fn captures_and_restores_the_original_affinity_of_only_one_window() {
        for original in [0, 1] {
            let mut desktop = Fake::new(Some(original));
            let mut lease = WindowLease::prepare(&mut desktop, 7).ok().unwrap();
            assert_eq!(lease.marker(), 7);
            assert!(desktop.changes.is_empty());
            assert_eq!(lease.apply(&mut desktop).as_str(), "active");
            desktop.foreground.set(2);
            assert_eq!(lease.restore(&mut desktop), Status::Restored);
            assert_eq!(desktop.changes, [(1, EXCLUDE), (1, original)]);
            assert_eq!(desktop.marker(1), 0);
            assert_eq!(desktop.affinity(2), Some(0));
            assert_eq!(desktop.affinity(3), Some(0));
        }
    }

    #[test]
    fn fails_closed_on_an_unreadable_or_foreign_window() {
        let mut desktop = Fake::new(None);
        assert!(matches!(WindowLease::prepare(&mut desktop, 1), Err(Status::Unavailable)));
        desktop.windows.get_mut(&1).unwrap().affinity = Some(0x20);
        assert!(matches!(WindowLease::prepare(&mut desktop, 1), Err(Status::Unavailable)));
        desktop.foreground.set(3);
        assert!(matches!(WindowLease::prepare(&mut desktop, 1), Err(Status::Unavailable)));
        desktop.supported = false;
        assert!(matches!(WindowLease::prepare(&mut desktop, 1), Err(Status::Unsupported)));
        assert!(desktop.changes.is_empty());
    }

    #[test]
    fn a_new_foreground_window_after_the_prompt_cannot_be_protected() {
        let mut desktop = Fake::new(Some(0));
        let mut lease = WindowLease::prepare(&mut desktop, 8).ok().unwrap();
        desktop.foreground.set(2);
        assert_eq!(lease.apply(&mut desktop), Status::Changed);
        assert_eq!(desktop.marker(1), 0);
        assert!(desktop.changes.is_empty());
    }

    #[test]
    fn existing_or_independently_changed_protection_is_never_overridden() {
        let mut desktop = Fake::new(Some(EXCLUDE));
        assert!(matches!(WindowLease::prepare(&mut desktop, 2), Err(Status::AlreadyProtected)));
        let mut desktop = Fake::new(Some(0));
        let mut lease = WindowLease::prepare(&mut desktop, 2).ok().unwrap();
        assert_eq!(lease.apply(&mut desktop), Status::Active);
        desktop.windows.get_mut(&1).unwrap().affinity = Some(1);
        assert_eq!(lease.restore(&mut desktop), Status::Changed);
        assert_eq!(desktop.affinity(1), Some(1));
        assert_eq!(desktop.changes, [(1, EXCLUDE)]);
    }

    #[test]
    fn reusing_a_handle_in_the_same_thread_does_not_restore_on_the_new_window() {
        let mut desktop = Fake::new(Some(0));
        let mut lease = WindowLease::prepare(&mut desktop, 2).ok().unwrap();
        assert_eq!(lease.apply(&mut desktop), Status::Active);
        desktop.windows.get_mut(&1).unwrap().marker = 0;
        assert_eq!(lease.restore(&mut desktop), Status::Changed);
        assert_eq!(desktop.changes, [(1, EXCLUDE)]);
    }

    #[test]
    fn an_unload_restores_or_drops_only_its_own_marker() {
        let mut desktop = Fake::new(Some(1));
        let pending = WindowLease::prepare(&mut desktop, 1).ok().unwrap();
        pending.unload(&mut desktop);
        assert!(desktop.changes.is_empty());
        assert_eq!(desktop.marker(1), 0);

        let mut active = WindowLease::prepare(&mut desktop, 2).ok().unwrap();
        assert_eq!(active.apply(&mut desktop), Status::Active);
        desktop.fail_set = true;
        assert_eq!(active.restore(&mut desktop), Status::RestoreFailed);
        desktop.fail_set = false;
        active.unload(&mut desktop);
        assert_eq!(desktop.changes, [(1, EXCLUDE), (1, 1)]);
    }
}
