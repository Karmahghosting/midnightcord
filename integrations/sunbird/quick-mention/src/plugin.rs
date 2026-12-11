/*
 * Midnightcord port of QuickMention for the Sunbird Rust SDK.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::mention;
use std::cell::RefCell;
use sunbird::plugin::{
    entities::Message,
    ui::{Action, Choice, MessageAction, add_message_action, current_place, insert_composer, toast},
};

const MENTION_ACTION: u32 = 0;

thread_local! {
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
}

fn selected_author(message: &Message) -> Option<u64> {
    mention::eligible_author(
        current_place().channel,
        message.channel(),
        message.author().and_then(|author| author.id()),
    )
}

struct MidnightcordQuickMention;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Insère la mention de l’auteur depuis le menu d’un message.",
    version: "0.1.0",
    author: "Midnightcord, port de QuickMention par kemo",
    enabled: false,
)]
impl Plugin for MidnightcordQuickMention {
    async fn init() -> Result<(), String> {
        let action = add_message_action(MENTION_ACTION, &MessageAction {
            row: Choice {
                label: "Mentionner l’auteur".to_owned(),
                icon: None,
                danger: false,
            },
            priority: 0,
            conditional: true,
            children: Vec::new(),
        })
        .map_err(|error| error.name().to_owned())?;
        ACTION.set(Some(action));
        Ok(())
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        tag == MENTION_ACTION && selected_author(message).is_some()
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != MENTION_ACTION || child.is_some() {
            return;
        }
        let Some(author) = selected_author(message) else {
            return;
        };
        if insert_composer(&mention::format_draft(author)).is_err() {
            toast("Le champ du message n’est pas disponible.");
        }
    }
}
