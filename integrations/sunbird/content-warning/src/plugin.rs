/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::rewrite_handler::Verdict;
use rules::{Incoming, Rules, Source};
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::{Body, Message, MessageFlags},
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
        key = "flagged", title = "Mots ou expressions sensibles", multiline, default = "",
        description = "Une expression par ligne, en respectant les majuscules. La liste locale vide désactive le filtre."
    )]
    words: String,
}

const EVENT: u32 = 1;
const HISTORY: u32 = 2;

struct Active {
    rules: Rules,
    _events: [Subscription; 2],
    _history: Interceptor,
}

thread_local! {
    static ACTIVE: RefCell<Option<Active>> = const { RefCell::new(None) };
}

fn configure(options: Options) -> Result<(), String> {
    let Some(rules) = Rules::parse(&options.words)? else {
        ACTIVE.set(None);
        return Ok(());
    };
    ACTIVE.with_borrow_mut(|current| {
        if let Some(active) = current {
            active.rules = rules;
            return Ok(());
        }
        let all = Filter { channel: None, guild: None, author: None };
        *current = Some(Active {
            rules,
            _events: [
                intercept(EVENT, Event::MessageCreate.name(), all).map_err(|e| e.name().to_owned())?,
                intercept(EVENT, Event::MessageUpdate.name(), all).map_err(|e| e.name().to_owned())?,
            ],
            _history: intercept_responses(HISTORY, &Route { method: Some(Method::Get), endpoint: Api::Messages.into() }),
        });
        Ok(())
    })
}

fn account() -> Option<u64> {
    let owner = foreground_user()?;
    (owner != 0 && current_user() == Some(owner)).then_some(owner)
}

fn empty(field: Value) -> bool {
    field.kind() == Kind::Array && field.items().is_empty()
}

// A text spoiler cannot conceal the rest of a rich message. Skip incomplete
// updates and non-text rows rather than removing any data or media.
fn plain(message: &Message, source: Source) -> bool {
    let json = message.json();
    let row = Incoming {
        id: message.id(),
        author: message.author().and_then(|author| author.id()),
        channel: message.channel(),
        guild: message.guild(),
        kind: json.get("type").filter(|v| v.kind() == Kind::Number).and_then(|v| v.unsigned()),
    };
    if !source.accepts(row)
        || json.get("guild_id").is_some_and(|id| id.kind() != Kind::Null && row.guild.is_none())
        || json.get("flags").is_none_or(|v| v.kind() != Kind::Number || v.unsigned().is_none())
        || message.flags().intersects(
            MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
                | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HIDDEN_SUSPENDED_USER
                | MessageFlags::IS_VOICE_MESSAGE | MessageFlags::HAS_SNAPSHOT | MessageFlags::IS_COMPONENTS_V2,
        )
    {
        return false;
    }
    ["attachments", "embeds"].iter().all(|key| json.get(key).is_some_and(empty))
        && ["components", "sticker_items", "stickers", "message_snapshots", "mentions", "mention_roles"]
            .iter().all(|key| json.get(key).is_none_or(empty))
        && ["poll", "deleted_at", "call", "activity"].iter()
            .all(|key| json.get(key).is_none_or(|v| v.kind() == Kind::Null))
        && ["deleted", "hidden", "redacted", "unavailable", "mention_everyone"].iter()
            .all(|key| json.get(key).is_none_or(|v| v.boolean() == Some(false)))
}

fn apply(rules: &Rules, source: Source, message: &Message) {
    let Some(content) = message.content() else { return };
    let Some(hidden) = rules.conceal(&content) else { return };
    if plain(message, source) && account() == Some(source.owner) {
        let _ = message.set_content(&hidden);
    }
}

struct MidnightcordContentWarning;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [rewrite, discord_write],
    settings: Options,
    description: "Masque localement les messages reçus en texte simple contenant une expression choisie. Clique sur le spoiler pour les lire.",
    author: "Midnightcord, port de ContentWarning par camila314",
    version: "0.1.0",
)]
impl Plugin for MidnightcordContentWarning {
    async fn init() -> Result<(), String> {
        configure(Options::load())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(error) = configure(options) {
            toast(&format!("Filtre inchangé. {error}"));
        }
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if tag == EVENT && let (Some(owner), Some(channel), Some(message)) = (account(), payload.channel(), payload.message()) {
            ACTIVE.with_borrow(|active| {
                if let Some(active) = active {
                    apply(&active.rules, Source { owner, channel, guild: payload.guild() }, &message);
                }
            });
        }
        Verdict::Keep
    }

    // Only alter the local response to a successful history read.
    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if tag != HISTORY || request.method != Method::Get || status != 200 || body.json()?.kind() != Kind::Array {
            return None;
        }
        let source = Source { owner: account()?, channel: request.channel?, guild: request.guild };
        ACTIVE.with_borrow(|active| {
            let Some(active) = active else { return };
            for message in body.messages().into_iter().take(100) {
                apply(&active.rules, source, &message);
            }
        });
        None
    }
}
