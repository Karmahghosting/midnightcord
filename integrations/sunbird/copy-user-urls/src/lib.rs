/*
 * Midnightcord port of CopyUserURLs by castdrian.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
const MIN_USER_ID: u64 = 10_000_000_000_000_000;

#[cfg(any(test, target_arch = "wasm32"))]
fn profile_url(user: u64) -> Option<String> {
    (user >= MIN_USER_ID).then(|| format!("<https://discord.com/users/{user}>"))
}

#[cfg(target_arch = "wasm32")]
mod plugin;

#[cfg(test)]
mod tests {
    use super::{MIN_USER_ID, profile_url};

    #[test]
    fn wraps_the_selected_profile_url_to_suppress_link_previews() {
        assert_eq!(
            profile_url(1337883355840118887).as_deref(),
            Some("<https://discord.com/users/1337883355840118887>")
        );
        assert_eq!(
            profile_url(u64::MAX).as_deref(),
            Some("<https://discord.com/users/18446744073709551615>")
        );
    }

    #[test]
    fn does_not_build_a_link_for_missing_or_too_short_ids() {
        assert!(profile_url(MIN_USER_ID).is_some());
        assert_eq!(profile_url(MIN_USER_ID - 1), None);
        assert_eq!(profile_url(0), None);
    }
}
