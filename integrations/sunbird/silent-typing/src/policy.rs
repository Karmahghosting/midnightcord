/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::BTreeSet;

const MAX_CHANNELS: usize = 128;
const MAX_LIST_BYTES: usize = 4_096;

#[derive(Default)]
pub(crate) struct Policy {
    enabled: bool,
    default_hidden: bool,
    channels: BTreeSet<u64>,
}

impl Policy {
    pub(crate) fn new(
        enabled: bool,
        default_hidden: bool,
        enabled_list: &str,
        disabled_list: &str,
    ) -> Self {
        let configured = if default_hidden { disabled_list } else { enabled_list };
        let mut channels = BTreeSet::new();
        if configured.len() <= MAX_LIST_BYTES {
            for id in configured.split(',').filter_map(|raw| channel_id(raw.trim())) {
                channels.insert(id);
                if channels.len() == MAX_CHANNELS {
                    break;
                }
            }
        }
        Self {
            enabled,
            default_hidden,
            channels,
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.enabled
    }

    pub(crate) fn suppresses(
        &self,
        post: bool,
        named_typing: bool,
        path: &str,
        typed_channel: Option<u64>,
    ) -> bool {
        if !self.enabled || !post || !named_typing {
            return false;
        }
        let Some(channel) = exact_typing_channel(path) else {
            return false;
        };
        typed_channel == Some(channel) && (self.default_hidden != self.channels.contains(&channel))
    }
}

fn exact_typing_channel(path: &str) -> Option<u64> {
    channel_id(path.strip_prefix("/channels/")?.strip_suffix("/typing")?)
}

fn channel_id(raw: &str) -> Option<u64> {
    if raw.is_empty()
        || raw.len() > 20
        || raw.starts_with('0')
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    raw.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHANNEL: u64 = 123456789012345678;
    const OTHER: u64 = 234567890123456789;
    const PATH: &str = "/channels/123456789012345678/typing";

    #[test]
    fn suppresses_only_exact_post_typing_for_the_typed_channel() {
        let policy = Policy::new(true, true, "", "");
        assert!(policy.suppresses(true, true, PATH, Some(CHANNEL)));
        assert!(!policy.suppresses(false, true, PATH, Some(CHANNEL)));
        assert!(!policy.suppresses(true, false, PATH, Some(CHANNEL)));
        assert!(!policy.suppresses(true, true, PATH, None));
        assert!(!policy.suppresses(true, true, PATH, Some(OTHER)));
        for unrelated in [
            "/channels/123456789012345678/messages",
            "/channels/123456789012345678/typing/",
            "/channels/123456789012345678/typing?mode=1",
            "/channels/123456789012345678/typing#extra",
            "/channels/123456789012345678/threads/typing",
            "/api/v10/channels/123456789012345678/typing",
            "/channels/0123456789012345678/typing",
            "/channels/0/typing",
        ] {
            assert!(!policy.suppresses(true, true, unrelated, Some(CHANNEL)));
        }
    }

    #[test]
    fn honors_classic_default_and_per_channel_exceptions() {
        let other_path = format!("/channels/{OTHER}/typing");
        assert!(!Policy::default().enabled());
        assert!(!Policy::default().suppresses(true, true, PATH, Some(CHANNEL)));
        assert!(!Policy::new(false, true, "", "").suppresses(true, true, PATH, Some(CHANNEL)));

        let configured = format!("\n {CHANNEL} , invalid, {CHANNEL}, 0, +{OTHER}, 0{OTHER}");
        let hide_by_default = Policy::new(true, true, "", &configured);
        assert!(hide_by_default.enabled());
        assert!(!hide_by_default.suppresses(true, true, PATH, Some(CHANNEL)));
        assert!(hide_by_default.suppresses(true, true, &other_path, Some(OTHER)));

        let visible_by_default = Policy::new(true, false, &configured, "");
        assert!(visible_by_default.suppresses(true, true, PATH, Some(CHANNEL)));
        assert!(!visible_by_default.suppresses(true, true, &other_path, Some(OTHER)));
    }

    #[test]
    fn configuration_bounds_cannot_change_the_selected_default() {
        let overlong = format!("{CHANNEL},{}", " ".repeat(MAX_LIST_BYTES));
        assert!(Policy::new(true, true, "", &overlong).suppresses(true, true, PATH, Some(CHANNEL)));
        assert!(!Policy::new(true, false, &overlong, "").suppresses(true, true, PATH, Some(CHANNEL)));
        let too_many = (1..=MAX_CHANNELS + 3).map(|id| id.to_string()).collect::<Vec<_>>().join(",");
        assert_eq!(Policy::new(true, true, "", &too_many).channels.len(), MAX_CHANNELS);
        assert_eq!(channel_id("18446744073709551616"), None);
    }
}
