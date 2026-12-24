/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::rewrite_handler::Verdict;
use rules::{Incoming, Rules, Source};
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::{Attachment, AttachmentFlags, Body, Message, MessageFlags},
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
    #[setting(
        key = "hideEmbeds", title = "Masquer aussi les aperçus de liens", default = false,
        description = "Les aperçus d’un message concerné disparaissent localement jusqu’au prochain chargement, sans spoiler pour les révéler."
    )]
    embeds: bool,
}

const EVENT: u32 = 1;
const HISTORY: u32 = 2;

struct Active {
    rules: Rules,
    embeds: bool,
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
            active.embeds = options.embeds;
            return Ok(());
        }
        let all = Filter { channel: None, guild: None, author: None };
        *current = Some(Active {
            rules,
            embeds: options.embeds,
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

impl rules::Attachment for Attachment {
    fn is_spoiler(&self) -> bool {
        self.flags().contains(AttachmentFlags::IS_SPOILER)
            || self.filename().is_some_and(|name| name.starts_with("SPOILER_"))
    }

    fn set_spoiler(&self, hidden: bool) -> bool {
        let mut flags = self.flags();
        flags.set(AttachmentFlags::IS_SPOILER, hidden);
        self.set_flags(flags).is_ok()
    }
}

// Interactive content cannot be covered by an attachment flag.
// Skip those rows and partial edits whose attachment list is unavailable.
fn eligible(message: &Message, source: Source, embeds: bool) -> bool {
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
    json.get("embeds").is_some_and(|field| field.kind() == Kind::Array && (embeds || field.items().is_empty()))
        && ["components", "sticker_items", "stickers", "message_snapshots", "mentions", "mention_roles"]
            .iter().all(|key| json.get(key).is_none_or(empty))
        && ["poll", "deleted_at", "call", "activity"].iter()
            .all(|key| json.get(key).is_none_or(|v| v.kind() == Kind::Null))
        && ["deleted", "hidden", "redacted", "unavailable", "mention_everyone"].iter()
            .all(|key| json.get(key).is_none_or(|v| v.boolean() == Some(false)))
}

fn apply(active: &Active, source: Source, message: &Message) {
    let Some(content) = message.content() else { return };
    let Some(hidden) = active.rules.conceal(&content) else { return };
    if !eligible(message, source, active.embeds) { return; }
    let previews = message.json().get("embeds").is_some_and(|field| !empty(field));
    let Some(raw) = message.json().get("attachments").filter(|v| v.kind() == Kind::Array) else { return };
    let files = raw.items();
    if files.len() > rules::MAX_ATTACHMENTS || files.iter().any(|file| {
        file.get("flags").is_some_and(|f| f.kind() != Kind::Number || f.unsigned().is_none())
    }) { return; }
    let attachments = message.attachments();
    if files.len() != attachments.len() || attachments.iter().any(|a| a.id().is_none_or(|id| id == 0))
        || account() != Some(source.owner)
    { return; }
    let flags = message.flags();
    rules::conceal_message(&attachments, || {
        if previews && message.set_flags(flags | MessageFlags::SUPPRESS_EMBEDS).is_err() { return false; }
        if message.set_content(&hidden).is_ok() { return true; }
        if previews { let _ = message.set_flags(flags); }
        false
    });
}

struct MidnightcordContentWarning;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [rewrite, discord_write],
    settings: Options,
    description: "Masque localement le texte, les fichiers joints et, au choix, les aperçus quand le texte contient une expression choisie. Clique sur chaque spoiler pour le révéler.",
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
                    apply(active, Source { owner, channel, guild: payload.guild() }, &message);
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
                apply(active, source, &message);
            }
        });
        None
    }
}
