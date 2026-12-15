/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
mod links;

#[cfg(target_arch = "wasm32")]
mod plugin;

#[cfg(any(test, target_arch = "wasm32"))]
#[derive(Clone, Copy, Eq, PartialEq)]
struct Ticket {
    tag: u32,
    owner: u64,
}

#[cfg(any(test, target_arch = "wasm32"))]
impl Ticket {
    fn is_current(self, active: Option<Self>, account: Option<u64>) -> bool {
        active == Some(self) && account == Some(self.owner)
    }
}

#[cfg(test)]
#[test]
fn only_the_current_ticket_for_the_active_account_can_continue() {
    let ticket = Ticket { tag: 8, owner: 42 };
    let replaced = Ticket { tag: 16, owner: 42 };
    assert!(ticket.is_current(Some(ticket), Some(42)));
    assert!(!ticket.is_current(Some(replaced), Some(42)));
    assert!(!ticket.is_current(None, Some(42)));
    assert!(!ticket.is_current(Some(ticket), Some(43)));
    assert!(!ticket.is_current(Some(ticket), None));
}
