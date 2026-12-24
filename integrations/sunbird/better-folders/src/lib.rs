/* Midnightcord port of Vencord BetterFolders by juby, AutumnVN and Nuckyz. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#![cfg(any(test, target_arch = "wasm32"))]

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");

#[derive(Clone, Copy)]
enum FolderTweak {
    Sidebar,
    SidebarAnimation,
    CloseOutside,
    CloseHome,
    CloseOthers,
    CloseSelected,
    ForceOpen,
}

impl FolderTweak {
    const COUNT: usize = Self::ForceOpen as usize + 1;

    // The WIT `tweaks.take` API takes the provider's name even on an older SDK.
    const fn name(self) -> &'static str {
        match self {
            Self::Sidebar => "folder-column",
            Self::SidebarAnimation => "folder-column-animation",
            Self::CloseOutside => "folder-close-outside",
            Self::CloseHome => "folder-close-home",
            Self::CloseOthers => "folder-close-others",
            Self::CloseSelected => "folder-close-selected",
            Self::ForceOpen => "folder-force-open",
        }
    }

    fn apply<T, E>(self, held: &mut [Option<T>; Self::COUNT], enabled: bool, take: impl FnOnce(&str) -> Result<T, E>) -> Result<(), E> {
        let current = &mut held[self as usize];
        if !enabled {
            *current = None;
        } else if current.is_none() {
            *current = Some(take(self.name())?);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    struct Hold<'a>(&'a RefCell<Vec<&'static str>>, &'static str);

    impl Drop for Hold<'_> {
        fn drop(&mut self) {
            self.0.borrow_mut().push(self.1);
        }
    }

    #[test]
    fn independently_acquires_and_releases_the_expected_public_tweaks() {
        let pairings = [
            (FolderTweak::Sidebar, "folder-column"),
            (FolderTweak::SidebarAnimation, "folder-column-animation"),
            (FolderTweak::CloseOutside, "folder-close-outside"),
            (FolderTweak::CloseHome, "folder-close-home"),
            (FolderTweak::CloseOthers, "folder-close-others"),
            (FolderTweak::CloseSelected, "folder-close-selected"),
            (FolderTweak::ForceOpen, "folder-force-open"),
        ];
        let released = RefCell::new(Vec::new());
        let mut held = [const { None }; FolderTweak::COUNT];
        for (tweak, expected) in pairings {
            tweak.apply(&mut held, true, |name| {
                assert_eq!(name, expected);
                Ok::<_, ()>(Hold(&released, expected))
            }).unwrap();
        }
        let unexpected = |_: &str| -> Result<Hold<'_>, ()> { panic!("a held or disabled tweak must not be acquired") };
        FolderTweak::CloseHome.apply(&mut held, true, unexpected).unwrap();
        FolderTweak::CloseHome.apply(&mut held, false, unexpected).unwrap();
        assert_eq!(*released.borrow(), ["folder-close-home"]);
        assert_eq!(held.iter().flatten().count(), FolderTweak::COUNT - 1);
    }

    #[test]
    fn older_hosts_keep_the_sidebar_when_animation_is_unavailable() {
        let mut held = [None; FolderTweak::COUNT];
        FolderTweak::Sidebar.apply(&mut held, true, |_| Ok::<_, ()>("drawer")).unwrap();
        let failed = FolderTweak::SidebarAnimation.apply(&mut held, true, |name| {
            assert_eq!(name, "folder-column-animation");
            Err(())
        });
        assert!(failed.is_err());
        assert!(held[FolderTweak::SidebarAnimation as usize].is_none());
        assert_eq!(held[FolderTweak::Sidebar as usize], Some("drawer"));
    }

    #[test]
    fn a_missing_provider_does_not_replace_a_held_tweak() {
        let mut held = [None; FolderTweak::COUNT];
        FolderTweak::Sidebar.apply(&mut held, true, |_| Ok::<_, &str>("drawer")).unwrap();
        assert_eq!(FolderTweak::ForceOpen.apply(&mut held, true, |_| Err("not-found-in-this-build")), Err("not-found-in-this-build"));
        assert_eq!(held[FolderTweak::Sidebar as usize], Some("drawer"));
        assert_eq!(held[FolderTweak::ForceOpen as usize], None);
    }
}
