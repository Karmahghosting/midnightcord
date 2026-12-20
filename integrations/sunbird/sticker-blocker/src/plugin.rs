/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::rewrite_handler::Verdict;
use rules::{Rules, Sticker};
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::{Body, Message},
    gateway::{Filter, Payload, Subscription},
    host::{current_user, foreground_user},
    json::{Kind, Value},
    rewrite::intercept,
    ui::toast,
};
use sunbird_sdk::{Api, Event};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "blockedStickers", title = "Stickers à masquer", multiline,
        description = "Identifiants séparés par des virgules ou des retours à la ligne. Liste locale commune aux comptes.",
        default = ""
    )]
    blocked: String,
    #[setting(
        key = "showMessage", title = "Afficher les identifiants des stickers masqués",
        description = "Un repère reste visible si le message serait vide.",
        default = false
    )]
    details: bool,
}

const CREATE: u32 = 1;
const UPDATE: u32 = 2;
const HISTORY: u32 = 3;
const LISTS: [&str; 2] = ["sticker_items", "stickers"];

struct Active {
    rules: Rules,
    _events: [Subscription; 2],
    _history: Interceptor,
}

thread_local! {
    static ACTIVE: RefCell<Option<Active>> = const { RefCell::new(None) };
}

fn configure(options: Options) -> Result<(), String> {
    let Some(rules) = Rules::parse(&options.blocked, options.details)? else {
        ACTIVE.set(None);
        return Ok(());
    };
    ACTIVE.with_borrow_mut(|current| {
        if let Some(active) = current {
            active.rules = rules;
        } else {
            let all = Filter { channel: None, guild: None, author: None };
            *current = Some(Active {
                rules,
                _events: [
                    intercept(CREATE, Event::MessageCreate.name(), all).map_err(|e| e.name().to_owned())?,
                    intercept(UPDATE, Event::MessageUpdate.name(), all).map_err(|e| e.name().to_owned())?,
                ],
                _history: intercept_responses(HISTORY, &Route {
                    method: Some(Method::Get),
                    endpoint: Api::Messages.into(),
                }),
            });
        }
        Ok(())
    })
}

fn account() -> Option<u64> {
    rules::account(current_user(), foreground_user())
}

// Keep the host's JSON for each retained item, including unknown sticker metadata.
fn stickers(message: &Value, key: &str) -> Option<Vec<Sticker>> {
    let Some(list) = message.get(key) else { return Some(Vec::new()) };
    if list.kind() == Kind::Null {
        return Some(Vec::new());
    }
    if list.kind() != Kind::Array {
        return None;
    }
    let items = list.items();
    if items.len() > 3 {
        return None;
    }
    items.into_iter().map(|item| {
        let id = rules::sticker_id(&item.get("id")?.text()?)?;
        Some(Sticker { id, json: item.to_text() })
    }).collect()
}

fn has_media(message: &Value) -> bool {
    ["attachments", "embeds", "components", "message_snapshots"].iter().any(|key| {
        message.get(key).is_some_and(|field| !field.items().is_empty())
    }) || message.get("poll").is_some_and(|field| field.kind() == Kind::Object)
}

fn apply(message: &Message, rules: &Rules, owner: u64, channel: u64, partial: bool) {
    let json = message.json();
    let [Some(items), Some(legacy)] = LISTS.map(|key| stickers(&json, key)) else { return };
    if items.is_empty() && legacy.is_empty() {
        return;
    }
    let author = message.author().and_then(|user| user.id());
    if !rules::incoming(owner, author, channel, message.channel()) {
        return;
    }
    let content = message.content();
    let text = content.as_deref().or_else(|| (!partial).then_some(""));
    let media = text.is_some_and(|text| text.trim().is_empty()) && has_media(&json);
    let Some(edit) = rules.filter([items, legacy], text, media) else { return };
    if account() != Some(owner) {
        return;
    }
    if let Some(text) = edit.content
        && message.set_content(&text).is_err()
    {
        return;
    }
    for (key, replacement) in LISTS.into_iter().zip(edit.lists) {
        if let Some(array) = replacement {
            json.set(key, &array);
        }
    }
}

struct MidnightcordStickerBlocker;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [rewrite, discord_write],
    settings: Options,
    description: "Masque localement les stickers choisis dans les messages reçus et l’historique chargé.",
    author: "Midnightcord, port de StickerBlocker par Samwich",
    version: "0.1.0",
)]
impl Plugin for MidnightcordStickerBlocker {
    async fn init() -> Result<(), String> {
        configure(Options::load())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(error) = configure(options) {
            toast(&format!("Filtre inchangé. {error}"));
        }
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if matches!(tag, CREATE | UPDATE)
            && let (Some(owner), Some(channel), Some(message)) = (account(), payload.channel(), payload.message())
        {
            ACTIVE.with_borrow(|active| {
                if let Some(active) = active {
                    apply(&message, &active.rules, owner, channel, tag == UPDATE);
                }
            });
        }
        Verdict::Keep
    }

    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if tag != HISTORY || request.method != Method::Get || status != 200 {
            return None;
        }
        let owner = account()?;
        let channel = request.channel?;
        if body.json()?.kind() != Kind::Array {
            return None;
        }
        ACTIVE.with_borrow(|active| {
            let Some(active) = active else { return };
            for message in body.messages().into_iter().take(100) {
                apply(&message, &active.rules, owner, channel, false);
            }
        });
        // Only the client's copy of the successful GET response is edited.
        None
    }
}
