/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use serde_json::{Value as Json, json};
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    host::current_user,
    json::{Kind, Value},
    ui::{Action, Choice, MessageAction, add_message_action, choose, copy, current_place, toast},
};

use crate::{message_menu_scope::Selection, redaction::Redaction};

const MENU: u32 = 1;

#[derive(PartialEq, Eq)]
struct Snapshot {
    metadata: String,
    text: Option<String>,
}

thread_local! {
    static FILTER: RefCell<Option<Redaction>> = const { RefCell::new(None) };
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
    static OFFER: Cell<Option<Selection>> = const { Cell::new(None) };
    static REVISION: Cell<u64> = const { Cell::new(0) };
}

fn unset(value: Option<Value>) -> bool {
    value.is_none_or(|value| value.kind() == Kind::Null || value.boolean() == Some(false))
}

fn visible_scope(message: &Message) -> Option<Selection> {
    let account = current_user()?;
    let place = current_place();
    let scope = Selection::new(Some(account), place.channel, place.guild, message.channel(), message.guild(), message.id())?;
    if message.flags().intersects(
        MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
            | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HAS_SNAPSHOT | MessageFlags::HIDDEN_SUSPENDED_USER
    ) { return None; }
    let json = message.json();
    if json.kind() != Kind::Object || !unset(json.get("deleted")) || !unset(json.get("redacted"))
        || json.get("deleted_at").is_some_and(|value| value.kind() != Kind::Null) { return None; }
    (current_user() == Some(account)).then_some(scope)
}

fn id(value: u64) -> Option<String> {
    (value >= 10_000_000_000_000_000).then(|| value.to_string())
}

fn integer(value: Value) -> Option<u64> {
    (value.kind() == Kind::Number).then(|| value.unsigned()).flatten()
}

fn snapshot(message: &Message, filter: &Redaction) -> Option<Snapshot> {
    let json = message.json();
    let mut metadata = json!({ "id": id(message.id()?)?, "channel_id": id(message.channel()?)? });
    if let Some(author) = message.author().and_then(|author| author.id()).and_then(id) {
        metadata["author"] = json!({ "id": author });
    }
    for key in ["timestamp", "edited_timestamp"] {
        if let Some(value) = json.get(key) {
            if key == "edited_timestamp" && value.kind() == Kind::Null { metadata[key] = Json::Null; }
            else if let Some(timestamp) = value.text().and_then(|text| filter.timestamp(text)) { metadata[key] = json!(timestamp); }
        }
    }
    for key in ["type", "flags"] {
        if let Some(value) = json.get(key).and_then(integer).and_then(|number| u32::try_from(number).ok()) {
            metadata[key] = json!(value);
        }
    }
    if let Some(pinned) = json.get("pinned").and_then(|value| value.boolean()) { metadata["pinned"] = json!(pinned); }

    let mut attachments = Vec::new();
    if let Some(list) = json.get("attachments").filter(|list| list.kind() == Kind::Array) {
        for item in list.items().into_iter().take(10) {
            if item.kind() != Kind::Object { continue; }
            let Some(item_id) = item.get("id").and_then(|value| value.unsigned()).and_then(id) else { continue; };
            let mut projected = json!({ "id": item_id });
            if let Some(name) = item.get("filename").and_then(|name| name.text()).and_then(|name| filter.safe_text(&name, 256)) {
                projected["filename"] = json!(name);
            }
            if let Some(size) = item.get("size").and_then(integer) { projected["size"] = json!(size); }
            attachments.push(projected);
        }
    }
    metadata["attachments"] = json!(attachments);

    let mut sticker_ids = std::collections::BTreeSet::new();
    let mut stickers = Vec::new();
    for field in ["sticker_items", "stickers"] {
        let Some(list) = json.get(field).filter(|list| list.kind() == Kind::Array) else { continue; };
        for item in list.items().into_iter().take(10) {
            let Some(item_id) = item.get("id").and_then(|value| value.unsigned()).and_then(id) else { continue; };
            let Some(format @ 1..=4) = item.get("format_type").and_then(integer) else { continue; };
            if !sticker_ids.insert(item_id.clone()) { continue; }
            let mut projected = json!({ "id": item_id, "format_type": format });
            if let Some(name) = item.get("name").and_then(|name| name.text()).and_then(|name| filter.safe_text(&name, 80)) {
                projected["name"] = json!(name);
            }
            stickers.push(projected);
        }
    }
    metadata["sticker_items"] = json!(stickers);
    let text = message.content().and_then(|text| filter.safe_text(&text, 8_000)).filter(|text| !text.is_empty());
    Some(Snapshot { metadata: serde_json::to_string_pretty(&metadata).ok()?, text })
}

fn choice(label: &str) -> Choice {
    Choice { label: label.to_owned(), icon: None, danger: false }
}

struct MidnightcordViewRaw;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    enabled: false,
    description: "Affiche et copie les données filtrées du message sélectionné.",
    author: "Midnightcord, port de ViewRaw",
    version: "0.1.0",
)]
impl Plugin for MidnightcordViewRaw {
    async fn init() -> Result<(), String> {
        FILTER.set(Some(Redaction::new().map_err(|_| "Impossible d’initialiser le filtre de données.".to_owned())?));
        let action = add_message_action(MENU, &MessageAction {
            row: choice("Voir les données du message"), priority: 0, conditional: true, children: Vec::new(),
        }).map_err(|error| error.name().to_owned())?;
        ACTION.set(Some(action));
        Ok(())
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        if tag != MENU { return false; }
        let scope = visible_scope(message);
        REVISION.set(REVISION.get().wrapping_add(1));
        OFFER.set(scope);
        scope.is_some()
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != MENU || child.is_some() { return; }
        let Some(scope) = OFFER.take() else { return; };
        if visible_scope(message) != Some(scope) { return; }
        let read = || FILTER.with_borrow(|filter| snapshot(message, filter.as_ref()?));
        let Some(shown) = read() else { return; };
        let revision = REVISION.get();
        let mut options = vec![choice("Copier le JSON")];
        let text = if let Some(content) = &shown.text {
            options.push(choice("Copier le texte"));
            format!("{}\n\nTexte brut\n{}", shown.metadata, content)
        } else { shown.metadata.clone() };
        let result = choose(Some("Données du message".to_owned()), Some(text), options).await;
        let value = match result {
            Some(0) => &shown.metadata,
            Some(1) => match &shown.text { Some(text) => text, None => return },
            _ => return,
        };
        if REVISION.get() != revision || visible_scope(message) != Some(scope) || read().as_ref() != Some(&shown) { return; }
        copy(value);
        toast("Données du message copiées.");
    }

    async fn account_switched(_user: u64) {
        REVISION.set(REVISION.get().wrapping_add(1));
        OFFER.set(None);
    }
}
