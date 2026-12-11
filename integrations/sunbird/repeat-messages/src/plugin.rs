/*
 * Midnightcord port of RepeatMessages for the Sunbird Rust SDK.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::draft::{Menu, Selection, safe_draft};
use std::cell::RefCell;
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    host::current_user,
    ui::{Action, Choice, MessageAction, add_message_action, current_place, insert_composer, toast},
};

const REPEAT: u32 = 0;

thread_local! {
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
    static MENU: RefCell<Menu> = RefCell::new(Menu::default());
}

fn selection(message: &Message) -> Option<Selection> {
    let account = current_user()?;
    let place = current_place();
    if current_user() != Some(account)
        || place.guild.zip(message.guild()).is_some_and(|(active, selected)| active != selected)
    {
        return None;
    }
    Selection::new(Some(account), place.channel, message.channel(), message.id())
}

fn candidate(message: &Message) -> Option<(Selection, String)> {
    let selected = selection(message)?;
    if message.flags().intersects(
        MessageFlags::SOURCE_MESSAGE_DELETED
            | MessageFlags::EPHEMERAL
            | MessageFlags::LOADING
            | MessageFlags::GUILD_FEED_HIDDEN
            | MessageFlags::IS_VOICE_MESSAGE
            | MessageFlags::HAS_SNAPSHOT
            | MessageFlags::IS_COMPONENTS_V2
            | MessageFlags::HIDDEN_SUSPENDED_USER,
    ) {
        return None;
    }
    let content = message.content()?;
    safe_draft(&content)?;
    Some((selected, content))
}

struct MidnightcordRepeatMessages;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Insère le texte du message sélectionné dans le brouillon de ce salon.",
    version: "0.1.0",
    author: "Midnightcord, port de RepeatMessages par Tolgchu et thororen",
    enabled: false,
)]
impl Plugin for MidnightcordRepeatMessages {
    async fn init() -> Result<(), String> {
        let action = add_message_action(REPEAT, &MessageAction {
            row: Choice {
                label: "Répéter dans le brouillon".to_owned(),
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
        tag == REPEAT && MENU.with_borrow_mut(|menu| menu.show(candidate(message).map(|(selection, _)| selection)))
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != REPEAT || child.is_some() {
            return;
        }
        let candidate = candidate(message);
        if !MENU.with_borrow_mut(|menu| menu.press(candidate.as_ref().map(|(selection, _)| *selection))) {
            return;
        }
        let Some((selected, text)) = candidate else { return };
        if selection(message) != Some(selected) {
            return;
        }
        if insert_composer(&text).is_err() {
            toast("Le champ du message n’est pas disponible.");
        }
    }

    async fn account_switched(user: u64) {
        MENU.with_borrow_mut(|menu| menu.switched(user));
    }
}
