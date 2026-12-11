/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) fn take_once<Lease, Error>(
    held: &mut Option<Lease>,
    take: impl FnOnce() -> Result<Lease, Error>,
) -> Result<(), Error> {
    if held.is_none() {
        *held = Some(take()?);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn keeps_one_native_resource_until_the_plugin_is_dropped() {
        struct TestLease<'a>(&'a Cell<u8>);
        impl Drop for TestLease<'_> {
            fn drop(&mut self) {
                self.0.set(self.0.get() + 1);
            }
        }

        let releases = Cell::new(0);
        let mut held = None;
        take_once(&mut held, || Ok::<_, ()>(TestLease(&releases))).unwrap();
        take_once(&mut held, || -> Result<TestLease<'_>, ()> {
            panic!("a second initialization must retain the first native resource")
        })
        .unwrap();
        assert_eq!(releases.get(), 0);
        drop(held);
        assert_eq!(releases.get(), 1);
    }

    #[test]
    fn reports_an_unsupported_tweak_and_allows_retry() {
        let mut held = None;
        assert_eq!(take_once(&mut held, || Err("unsupported")), Err("unsupported"));
        assert_eq!(held, None);
        take_once(&mut held, || Ok::<_, ()>(())).unwrap();
        assert_eq!(held, Some(()));
    }
}
