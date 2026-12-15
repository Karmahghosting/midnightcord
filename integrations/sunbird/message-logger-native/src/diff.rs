/* SPDX-License-Identifier: GPL-3.0-or-later */

const MAX_WORDS: usize = 112;

pub(crate) struct Changes {
    pub(crate) removed: String,
    pub(crate) added: String,
}

fn joined(blocks: &[Vec<&str>]) -> String {
    blocks.iter().filter(|block| !block.is_empty()).map(|block| block.join(" ")).collect::<Vec<_>>().join(" … ")
}

pub(crate) fn differences(before: &str, after: &str) -> Option<Changes> {
    let old = before.split_whitespace().take(MAX_WORDS + 1).collect::<Vec<_>>();
    let new = after.split_whitespace().take(MAX_WORDS + 1).collect::<Vec<_>>();
    if old == new || old.len() > MAX_WORDS || new.len() > MAX_WORDS { return None; }

    let columns = new.len() + 1;
    let offset = |old_index: usize, new_index: usize| old_index * columns + new_index;
    let mut shared = vec![0_u8; (old.len() + 1) * columns];
    for left in (0..old.len()).rev() {
        for right in (0..new.len()).rev() {
            shared[offset(left, right)] = if old[left] == new[right] {
                1 + shared[offset(left + 1, right + 1)]
            } else {
                shared[offset(left + 1, right)].max(shared[offset(left, right + 1)])
            };
        }
    }

    let mut removed = Vec::new();
    let mut added = Vec::new();
    let (mut removed_run, mut added_run) = (Vec::new(), Vec::new());
    let (mut left, mut right) = (0, 0);
    while left < old.len() || right < new.len() {
        if left < old.len() && right < new.len() && old[left] == new[right] {
            if !removed_run.is_empty() { removed.push(std::mem::take(&mut removed_run)); }
            if !added_run.is_empty() { added.push(std::mem::take(&mut added_run)); }
            left += 1;
            right += 1;
        } else if left < old.len()
            && (right == new.len() || shared[offset(left + 1, right)] >= shared[offset(left, right + 1)])
        {
            removed_run.push(old[left]);
            left += 1;
        } else {
            added_run.push(new[right]);
            right += 1;
        }
    }
    removed.push(removed_run);
    added.push(added_run);
    Some(Changes { removed: joined(&removed), added: joined(&added) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_separate_changed_spans_in_reading_order() {
        let changes = differences("Le chat dort dans sa boîte", "Le chien dort près de sa boîte").unwrap();
        assert_eq!(changes.removed, "chat … dans");
        assert_eq!(changes.added, "chien … près de");
    }

    #[test]
    fn handles_a_single_side_and_rejects_equal_or_oversized_input() {
        let added = differences("Planning", "Planning actualisé").unwrap();
        assert!(added.removed.is_empty());
        assert_eq!(added.added, "actualisé");
        let removed = differences("Une idée lumineuse", "Une idée").unwrap();
        assert_eq!(removed.removed, "lumineuse");
        assert!(removed.added.is_empty());
        assert!(differences("Le jour", "Le  jour").is_none());
        assert!(differences(&"mot ".repeat(MAX_WORDS + 1), "").is_none());
    }
}
