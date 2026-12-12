/* SPDX-License-Identifier: GPL-3.0-or-later */

#[derive(Clone, Copy)]
#[cfg_attr(target_arch = "wasm32", derive(sunbird_sdk::Choice))]
pub(crate) enum OwnAction {
    #[cfg_attr(target_arch = "wasm32", choice(value = "EDIT", label = "Modifier"))]
    Edit,
    #[cfg_attr(target_arch = "wasm32", choice(value = "REPLY", label = "Répondre"))]
    Reply,
    #[cfg_attr(target_arch = "wasm32", choice(value = "COPY_LINK", label = "Copier le lien du message"))]
    CopyLink,
    #[cfg_attr(target_arch = "wasm32", choice(value = "COPY_ID", label = "Copier l’identifiant du message"))]
    CopyId,
    #[cfg_attr(target_arch = "wasm32", choice(value = "COPY_CONTENT", label = "Copier le texte"))]
    CopyContent,
    #[cfg_attr(target_arch = "wasm32", choice(value = "COPY_USER_ID", label = "Copier l’identifiant de l’auteur"))]
    CopyUserId,
    #[cfg_attr(target_arch = "wasm32", choice(value = "NONE", label = "Aucune action"))]
    None,
}

#[derive(Clone, Copy)]
#[cfg_attr(target_arch = "wasm32", derive(sunbird_sdk::Choice))]
pub(crate) enum OtherAction {
    #[cfg_attr(target_arch = "wasm32", choice(value = "REPLY", label = "Répondre"))]
    Reply,
    #[cfg_attr(target_arch = "wasm32", choice(value = "COPY_LINK", label = "Copier le lien du message"))]
    CopyLink,
    #[cfg_attr(target_arch = "wasm32", choice(value = "COPY_ID", label = "Copier l’identifiant du message"))]
    CopyId,
    #[cfg_attr(target_arch = "wasm32", choice(value = "COPY_CONTENT", label = "Copier le texte"))]
    CopyContent,
    #[cfg_attr(target_arch = "wasm32", choice(value = "COPY_USER_ID", label = "Copier l’identifiant de l’auteur"))]
    CopyUserId,
    #[cfg_attr(target_arch = "wasm32", choice(value = "NONE", label = "Aucune action"))]
    None,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Action {
    Edit,
    Reply,
    Copy(CopyAction),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CopyAction {
    Link,
    Id,
    Content,
    UserId,
}

pub(crate) fn select_action(
    account: Option<u64>,
    message_author: Option<u64>,
    own: OwnAction,
    others: OtherAction,
) -> Option<Action> {
    let account = account.filter(|id| *id != 0)?;
    let author = message_author.filter(|id| *id != 0)?;
    if account == author {
        match own {
            OwnAction::Edit => Some(Action::Edit),
            OwnAction::Reply => Some(Action::Reply),
            OwnAction::CopyLink => Some(Action::Copy(CopyAction::Link)),
            OwnAction::CopyId => Some(Action::Copy(CopyAction::Id)),
            OwnAction::CopyContent => Some(Action::Copy(CopyAction::Content)),
            OwnAction::CopyUserId => Some(Action::Copy(CopyAction::UserId)),
            OwnAction::None => None,
        }
    } else {
        match others {
            OtherAction::Reply => Some(Action::Reply),
            OtherAction::CopyLink => Some(Action::Copy(CopyAction::Link)),
            OtherAction::CopyId => Some(Action::Copy(CopyAction::Id)),
            OtherAction::CopyContent => Some(Action::Copy(CopyAction::Content)),
            OtherAction::CopyUserId => Some(Action::Copy(CopyAction::UserId)),
            OtherAction::None => None,
        }
    }
}

pub(crate) fn clipboard_text(
    action: CopyAction,
    message: u64,
    channel: u64,
    guild: Option<u64>,
    author: u64,
    content: Option<String>,
) -> Option<String> {
    if message == 0 || channel == 0 || author == 0 || guild == Some(0) {
        return None;
    }
    match action {
        CopyAction::Link => {
            let server = guild.map_or_else(|| "@me".to_owned(), |id| id.to_string());
            Some(format!("https://discord.com/channels/{server}/{channel}/{message}"))
        }
        CopyAction::Id => Some(message.to_string()),
        CopyAction::UserId => Some(author.to_string()),
        CopyAction::Content => content.filter(|text| {
            !text.trim().is_empty() && text.len() <= 16_000 && text.encode_utf16().count() <= 4_000
                && !text.contains("||") && !text.contains('\0')
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_edit_own_messages_and_reply_to_other_people() {
        let account = Some(111222333444555666);
        assert_eq!(select_action(account, account, OwnAction::Edit, OtherAction::Reply), Some(Action::Edit));
        assert_eq!(
            select_action(account, Some(222333444555666777), OwnAction::Edit, OtherAction::Reply),
            Some(Action::Reply)
        );
    }

    #[test]
    fn respects_the_configured_draft_actions_or_missing_context() {
        let account = Some(111222333444555666);
        assert_eq!(select_action(account, account, OwnAction::Reply, OtherAction::None), Some(Action::Reply));
        assert_eq!(select_action(account, account, OwnAction::None, OtherAction::Reply), None);
        assert_eq!(select_action(account, Some(u64::MAX), OwnAction::Edit, OtherAction::None), None);
        assert_eq!(select_action(None, account, OwnAction::Edit, OtherAction::Reply), None);
        assert_eq!(select_action(account, None, OwnAction::Edit, OtherAction::Reply), None);
        assert_eq!(select_action(account, Some(0), OwnAction::Edit, OtherAction::Reply), None);
    }

    #[test]
    fn own_messages_and_other_messages_keep_independent_clipboard_actions() {
        let account = Some(111222333444555666);
        let other = Some(222333444555666777);
        for (own, others, selected) in [
            (OwnAction::CopyLink, OtherAction::CopyLink, CopyAction::Link),
            (OwnAction::CopyId, OtherAction::CopyId, CopyAction::Id),
            (OwnAction::CopyContent, OtherAction::CopyContent, CopyAction::Content),
            (OwnAction::CopyUserId, OtherAction::CopyUserId, CopyAction::UserId),
        ] {
            assert_eq!(select_action(account, account, own, OtherAction::None), Some(Action::Copy(selected)));
            assert_eq!(select_action(account, other, OwnAction::Edit, others), Some(Action::Copy(selected)));
        }
    }

    #[test]
    fn builds_exact_links_and_ids_without_requiring_any_message_text() {
        let payload = |action, guild| clipboard_text(action, 123, 456, guild, 999, None);
        assert_eq!(payload(CopyAction::Link, Some(789)).as_deref(), Some("https://discord.com/channels/789/456/123"));
        assert_eq!(payload(CopyAction::Link, None).as_deref(), Some("https://discord.com/channels/@me/456/123"));
        assert_eq!(payload(CopyAction::Link, Some(0)), None);
        assert_eq!(payload(CopyAction::Id, None).as_deref(), Some("123"));
        assert_eq!(payload(CopyAction::UserId, None).as_deref(), Some("999"));
    }

    #[test]
    fn only_copies_bounded_text_without_hidden_spoilers() {
        let payload = |text| clipboard_text(CopyAction::Content, 123, 456, None, 999, Some(text));
        assert_eq!(payload("Un été à Paris.\nÇa va ?".to_owned()).as_deref(), Some("Un été à Paris.\nÇa va ?"));
        for invalid in [String::new(), "   ".to_owned(), "Avant ||masqué||".to_owned(), "Nul\0caché".to_owned(), "🎵".repeat(2001)] {
            assert_eq!(payload(invalid), None);
        }
    }
}
