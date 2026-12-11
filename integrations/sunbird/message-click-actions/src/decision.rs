/* SPDX-License-Identifier: GPL-3.0-or-later */

#[derive(Clone, Copy)]
#[cfg_attr(target_arch = "wasm32", derive(sunbird_sdk::Choice))]
pub(crate) enum OwnAction {
    #[cfg_attr(target_arch = "wasm32", choice(value = "EDIT", label = "Modifier"))]
    Edit,
    #[cfg_attr(target_arch = "wasm32", choice(value = "REPLY", label = "Répondre"))]
    Reply,
    #[cfg_attr(target_arch = "wasm32", choice(value = "NONE", label = "Aucune action"))]
    None,
}

#[derive(Clone, Copy)]
#[cfg_attr(target_arch = "wasm32", derive(sunbird_sdk::Choice))]
pub(crate) enum OtherAction {
    #[cfg_attr(target_arch = "wasm32", choice(value = "REPLY", label = "Répondre"))]
    Reply,
    #[cfg_attr(target_arch = "wasm32", choice(value = "NONE", label = "Aucune action"))]
    None,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum DraftAction {
    Edit,
    Reply,
}

pub(crate) fn select_draft(
    account: Option<u64>,
    message_author: Option<u64>,
    own: OwnAction,
    others: OtherAction,
) -> Option<DraftAction> {
    let account = account.filter(|id| *id != 0)?;
    let author = message_author.filter(|id| *id != 0)?;
    if account == author {
        match own {
            OwnAction::Edit => Some(DraftAction::Edit),
            OwnAction::Reply => Some(DraftAction::Reply),
            OwnAction::None => None,
        }
    } else {
        match others {
            OtherAction::Reply => Some(DraftAction::Reply),
            OtherAction::None => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_edit_own_messages_and_reply_to_other_people() {
        let account = Some(111222333444555666);
        assert_eq!(select_draft(account, account, OwnAction::Edit, OtherAction::Reply), Some(DraftAction::Edit));
        assert_eq!(
            select_draft(account, Some(222333444555666777), OwnAction::Edit, OtherAction::Reply),
            Some(DraftAction::Reply)
        );
    }

    #[test]
    fn respects_the_configured_draft_actions_or_missing_context() {
        let account = Some(111222333444555666);
        assert_eq!(select_draft(account, account, OwnAction::Reply, OtherAction::None), Some(DraftAction::Reply));
        assert_eq!(select_draft(account, account, OwnAction::None, OtherAction::Reply), None);
        assert_eq!(select_draft(account, Some(u64::MAX), OwnAction::Edit, OtherAction::None), None);
        assert_eq!(select_draft(None, account, OwnAction::Edit, OtherAction::Reply), None);
        assert_eq!(select_draft(account, None, OwnAction::Edit, OtherAction::Reply), None);
        assert_eq!(select_draft(account, Some(0), OwnAction::Edit, OtherAction::Reply), None);
    }
}
