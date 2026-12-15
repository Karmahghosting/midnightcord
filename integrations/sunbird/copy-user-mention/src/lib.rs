/*
 * Midnightcord port of CopyUserMention by Cortex and castdrian.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

#[cfg(any(test, target_arch = "wasm32"))]
const MIN_USER_ID: u64 = 10_000_000_000_000_000;

#[cfg(any(test, target_arch = "wasm32"))]
fn mention(user: u64) -> Option<String> {
    (user >= MIN_USER_ID).then(|| format!("<@{user}>"))
}

#[cfg(target_arch = "wasm32")]
mod plugin;

#[cfg(test)]
mod tests {
    use super::{MIN_USER_ID, mention};

    #[test]
    fn retains_the_full_selected_user_id_in_discord_markup() {
        assert_eq!(mention(100000000000000001).as_deref(), Some("<@100000000000000001>"));
        assert_eq!(mention(u64::MAX).as_deref(), Some("<@18446744073709551615>"));
    }

    #[test]
    fn declines_absent_or_too_short_ids() {
        assert_eq!(mention(0), None);
        assert_eq!(mention(MIN_USER_ID - 1), None);
        assert_eq!(mention(MIN_USER_ID).as_deref(), Some("<@10000000000000000>"));
    }
}
