/* Midnightcord port of Vencord NoProfileThemes by TheKodeToad. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#[cfg(any(test, target_arch = "wasm32"))]
fn visible_profile(acting: u64, requested: u64, returned: u64) -> bool {
    acting != 0 && requested != 0 && acting != requested && requested == returned
}

#[cfg(target_arch = "wasm32")]
include!("plugin.rs");

#[cfg(test)]
mod tests {
    use super::visible_profile;

    #[test]
    fn only_a_known_other_profile_with_the_requested_identity_is_filtered() {
        assert!(visible_profile(101, 202, 202));
        assert!(!visible_profile(101, 101, 101));
        assert!(!visible_profile(101, 202, 303));
        assert!(!visible_profile(0, 202, 202));
        assert!(!visible_profile(101, 0, 0));
    }
}
