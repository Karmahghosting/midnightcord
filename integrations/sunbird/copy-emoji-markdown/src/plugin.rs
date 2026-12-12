/*
 * Midnightcord port of CopyEmojiMarkdown by HappyEnderman and Vishnya.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::expressions::{Format, clipboard_text};
use super::selection::{Menu, Preview, Selection};
use std::cell::RefCell;
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    host::current_user,
    json::{Kind as JsonKind, Value as JsonValue},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    ui::{Action, Choice, MessageAction, add_message_action, copy, current_place, toast},
};

const CUSTOM: u32 = 0;
const UNICODE: u32 = 1;
const UNICODE_SETTING: &str = "copyEmojiMarkdownUnicode";

thread_local! {
    static ACTIONS: RefCell<Vec<Action>> = const { RefCell::new(Vec::new()) };
    static MENU: RefCell<Menu> = RefCell::new(Menu::default());
}

fn format(tag: u32) -> Option<Format> {
    match tag {
        CUSTOM => Some(Format::Custom),
        UNICODE => Some(Format::Unicode),
        _ => None,
    }
}

fn selection(message: &Message) -> Option<Selection> {
    let account = current_user()?;
    let place = current_place();
    let selected = Selection::new(Some(account), place.channel, place.guild, message.channel(), message.guild(), message.id())?;
    (current_user() == Some(account)).then_some(selected)
}

fn unmarked(field: Option<JsonValue>) -> bool {
    field.is_none_or(|value| value.kind() == JsonKind::Null || value.boolean() == Some(false))
}

fn visible_message(message: &Message) -> bool {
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
        return false;
    }
    let json = message.json();
    // Read only visibility metadata from the selected message; never materialize its JSON text.
    if json.kind() != JsonKind::Object {
        return false;
    }
    let fields = json.fields(&["type", "flags", "deleted", "redacted", "deleted_at"].map(str::to_owned));
    let Ok([message_type, flags, deleted, redacted, deleted_at]): Result<[Option<JsonValue>; 5], _> = fields.try_into() else {
        return false;
    };
    message_type.is_none_or(|value| value.kind() == JsonKind::Number && matches!(value.unsigned(), Some(0 | 19)))
        && flags.is_none_or(|value| value.kind() == JsonKind::Number && value.unsigned().is_some_and(|flags| u32::try_from(flags).is_ok()))
        && unmarked(deleted)
        && unmarked(redacted)
        && deleted_at.is_none_or(|value| value.kind() == JsonKind::Null)
}

fn preview(message: &Message, format: Format) -> Option<Preview> {
    let selected = selection(message)?;
    let allowed = !matches!(format, Format::Unicode) || matches!(get(UNICODE_SETTING), Value::Switch(true));
    let output = if allowed && visible_message(message) {
        message.content().and_then(|content| clipboard_text(&content, format))
    } else {
        None
    };
    (selection(message) == Some(selected)).then_some(Preview { selected, output })
}

fn add_action(tag: u32, label: &str) -> Result<Action, String> {
    add_message_action(tag, &MessageAction {
        row: Choice { label: label.to_owned(), icon: None, danger: false },
        priority: 0,
        conditional: true,
        children: Vec::new(),
    }).map_err(|error| error.name().to_owned())
}

struct MidnightcordCopyEmojiMarkdown;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Copie les codes des émojis personnalisés et les émojis Unicode depuis le menu des messages.",
    version: "0.1.0",
    author: "Midnightcord, port de CopyEmojiMarkdown par HappyEnderman et Vishnya",
    enabled: false,
)]
impl Plugin for MidnightcordCopyEmojiMarkdown {
    async fn init() -> Result<(), String> {
        define(&[Spec {
            key: UNICODE_SETTING.to_owned(),
            title: "Copier les émojis Unicode depuis les messages".to_owned(),
            description: None,
            kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
        }]);
        let custom = add_action(CUSTOM, "Copier les émojis en Markdown")?;
        let unicode = add_action(UNICODE, "Copier les émojis Unicode")?;
        ACTIONS.set(vec![custom, unicode]);
        Ok(())
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        let Some(format) = format(tag) else { return false };
        let observed = preview(message, format);
        MENU.with_borrow_mut(|menu| menu.show(format, observed))
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        let Some(format) = format(tag) else { return };
        if child.is_some() {
            return;
        }
        let observed = preview(message, format);
        let Some((selected, output)) = MENU.with_borrow_mut(|menu| menu.take(format, observed)) else { return };
        if selection(message) != Some(selected) {
            return;
        }
        copy(&output);
        toast(match format {
            Format::Custom => "Émojis copiés en Markdown.",
            Format::Unicode => "Émojis Unicode copiés.",
        });
    }

    async fn account_switched(_user: u64) {
        MENU.with_borrow_mut(Menu::clear);
    }
}
