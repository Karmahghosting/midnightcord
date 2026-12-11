/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) struct SoundVolume<Lease> {
    current: Option<(u8, Lease)>,
}

impl<Lease> SoundVolume<Lease> {
    pub(crate) const fn new() -> Self {
        Self { current: None }
    }

    pub(crate) fn apply<Error>(
        &mut self,
        volume: f64,
        take: impl FnOnce(u8) -> Result<Lease, Error>,
    ) -> Result<(), Error> {
        let percent = normalise(volume);
        if percent == 100 {
            self.current = None;
        } else if self.current.as_ref().is_none_or(|(current, _)| *current != percent) {
            // Until the new value is available, retain the previous native setting.
            self.current = Some((percent, take(percent)?));
        }
        Ok(())
    }
}

fn normalise(volume: f64) -> u8 {
    if !volume.is_finite() {
        return 100;
    }
    volume.round().clamp(0.0, 100.0) as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, rc::Rc};

    #[test]
    fn clamps_and_rounds_valid_numeric_settings() {
        assert_eq!(normalise(-12.0), 0);
        assert_eq!(normalise(0.0), 0);
        assert_eq!(normalise(41.8), 42);
        assert_eq!(normalise(130.0), 100);
        assert_eq!(normalise(f64::NAN), 100);
        assert_eq!(normalise(f64::NEG_INFINITY), 100);
    }

    #[test]
    fn acquires_once_per_new_setting_and_releases_when_reset_or_dropped() {
        let events = Rc::new(RefCell::new(vec![]));
        type Event = (&'static str, u8);
        struct TestLease(u8, Rc<RefCell<Vec<Event>>>);
        impl Drop for TestLease {
            fn drop(&mut self) {
                self.1.borrow_mut().push(("release", self.0));
            }
        }
        let take = |percent| {
            events.borrow_mut().push(("take", percent));
            Ok::<_, ()>(TestLease(percent, Rc::clone(&events)))
        };
        let mut volume = SoundVolume::new();
        volume.apply(100.0, take).unwrap();
        volume.apply(25.0, take).unwrap();
        volume.apply(25.4, take).unwrap();
        assert_eq!(volume.apply(50.0, |_| Err(())), Err(()));
        volume.apply(0.0, take).unwrap();
        volume.apply(100.0, take).unwrap();
        volume.apply(1.0, take).unwrap();
        drop(volume);

        assert_eq!(
            *events.borrow(),
            [
                ("take", 25), ("take", 0), ("release", 25), ("release", 0),
                ("take", 1), ("release", 1),
            ]
        );
    }
}
