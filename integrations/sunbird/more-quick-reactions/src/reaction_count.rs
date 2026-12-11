/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) fn apply<Lease, Error>(
    held: &mut Option<(u8, Lease)>,
    setting: f64,
    take: impl FnOnce(u8) -> Result<Lease, Error>,
) -> Result<(), Error> {
    let count = bounded_count(setting);
    if held.as_ref().is_none_or(|(current, _)| *current != count) {
        // Keep the previous setting if the new value cannot be applied.
        *held = Some((count, take(count)?));
    }
    Ok(())
}

fn bounded_count(setting: f64) -> u8 {
    if setting.is_finite() {
        setting.round().clamp(1.0, 20.0) as u8
    } else {
        5
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, rc::Rc};

    #[test]
    fn clamps_classic_values_to_the_native_range() {
        assert_eq!(bounded_count(0.0), 1);
        assert_eq!(bounded_count(4.6), 5);
        assert_eq!(bounded_count(42.0), 20);
        assert_eq!(bounded_count(f64::NAN), 5);
        assert_eq!(bounded_count(f64::INFINITY), 5);
    }

    #[test]
    fn applies_only_changes_and_keeps_the_current_lease_if_the_host_refuses_a_count() {
        type Event = (&'static str, u8);
        struct TestLease(u8, Rc<RefCell<Vec<Event>>>);
        impl Drop for TestLease {
            fn drop(&mut self) {
                self.1.borrow_mut().push(("release", self.0));
            }
        }
        let events = Rc::new(RefCell::new(vec![]));
        let take = |count| {
            events.borrow_mut().push(("take", count));
            Ok::<_, ()>(TestLease(count, Rc::clone(&events)))
        };
        let mut held = None;
        apply(&mut held, 5.0, take).unwrap();
        apply(&mut held, 5.4, take).unwrap();
        assert_eq!(apply(&mut held, 10.0, |_| Err(())), Err(()));
        assert_eq!(held.as_ref().map(|(setting, _)| *setting), Some(5));
        apply(&mut held, 30.0, take).unwrap();
        drop(held);
        assert_eq!(*events.borrow(), [("take", 5), ("take", 20), ("release", 5), ("release", 20)]);
    }
}
