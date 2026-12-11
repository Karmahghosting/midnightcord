/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) fn eligible_author(
    active_channel: Option<u64>,
    message_channel: Option<u64>,
    author: Option<u64>,
) -> Option<u64> {
    let active = active_channel.filter(|id| *id != 0)?;
    if message_channel != Some(active) {
        return None;
    }
    author.filter(|id| *id != 0)
}

pub(crate) fn format_draft(author: u64) -> String {
    format!("<@{author}> ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_the_cached_author_as_a_draft_mention_without_losing_snowflake_precision() {
        let author = 111222333444555666;
        assert_eq!(
            format_draft(eligible_author(Some(7), Some(7), Some(author)).unwrap()),
            "<@111222333444555666> "
        );
        assert_eq!(format_draft(u64::MAX), "<@18446744073709551615> ");
    }

    #[test]
    fn rejects_missing_or_stale_contexts_and_unavailable_authors() {
        assert_eq!(eligible_author(None, Some(7), Some(1)), None);
        assert_eq!(eligible_author(Some(8), Some(7), Some(1)), None);
        assert_eq!(eligible_author(Some(7), None, Some(1)), None);
        assert_eq!(eligible_author(Some(0), Some(0), Some(1)), None);
        assert_eq!(eligible_author(Some(7), Some(7), None), None);
        assert_eq!(eligible_author(Some(7), Some(7), Some(0)), None);
    }
}
