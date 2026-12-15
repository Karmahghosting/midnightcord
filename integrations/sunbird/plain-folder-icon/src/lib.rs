/* Midnightcord port of Vencord PlainFolderIcon by botato. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#![cfg(any(test, target_arch = "wasm32"))]

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");

// Sunbird's public `tweaks.take` accepts names across SDK versions.
const PLAIN_FOLDER_ICONS: &str = "plain-folder-icons";

fn apply<T, E>(held: &mut Option<T>, enabled: bool, take: impl FnOnce(&str) -> Result<T, E>) -> Result<(), E> {
    if !enabled {
        *held = None;
    } else if held.is_none() {
        *held = Some(take(PLAIN_FOLDER_ICONS)?);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    struct Hold<'a>(&'a Cell<u32>);

    impl Drop for Hold<'_> {
        fn drop(&mut self) {
            self.0.set(self.0.get() + 1);
        }
    }

    #[test]
    fn disables_without_a_provider_and_releases_an_enabled_tweak_once() {
        let releases = Cell::new(0);
        let mut held = None;
        let unexpected = |_: &str| -> Result<Hold<'_>, &'static str> { panic!("the tweak must not be acquired here") };
        apply(&mut held, false, unexpected).unwrap();
        apply(&mut held, true, |name| {
            assert_eq!(name, "plain-folder-icons");
            Ok::<_, &str>(Hold(&releases))
        }).unwrap();
        apply(&mut held, true, unexpected).unwrap();
        assert_eq!(releases.get(), 0);
        apply(&mut held, false, unexpected).unwrap();
        assert_eq!(releases.get(), 1);
    }

    #[test]
    fn an_older_runtime_returns_unavailable_without_holding_a_tweak() {
        let mut held = None;
        assert_eq!(apply::<(), _>(&mut held, true, |_| Err("not-found-in-this-build")), Err("not-found-in-this-build"));
        assert!(held.is_none());
    }
}
