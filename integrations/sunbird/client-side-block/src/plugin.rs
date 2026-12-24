/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::rewrite_handler::Verdict;
use rules::Rules;
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::{Body, Message},
    gateway::{Filter, Payload, Subscription},
    host::{current_user, foreground_user},
    rewrite::intercept,
    ui::toast,
};
use sunbird_sdk::{Api, Event};

#[derive(Clone, Copy, PartialEq, Eq, sunbird_sdk::Choice)]
enum Reply {
    #[choice(value = "displayText", label = "Indiquer que le message est masqué")]
    Placeholder,
    #[choice(value = "hideReply", label = "Masquer la citation et garder la réponse")]
    Hidden,
}

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "usersToBlock", title = "Personnes à masquer localement", multiline,
        description = "Identifiants séparés par des virgules ou un par ligne. Liste commune aux comptes de cette installation.",
        default = ""
    )]
    users: String,
    #[setting(key = "guildWhiteList", title = "Limiter à ces serveurs (identifiants)", default = "")]
    included: String,
    #[setting(key = "guildBlackList", title = "Exclure ces serveurs (identifiants)", default = "")]
    excluded: String,
    #[setting(key = "blockedReplyDisplay", title = "Réponses à une personne masquée", default = Reply::Placeholder)]
    reply: Reply,
}

const CREATE: u32 = 1;
const UPDATE: u32 = 2;
const HISTORY: u32 = 3;
const TYPING: u32 = 4;

struct Active {
    rules: Rules,
    reply: Reply,
    _events: [Subscription; 2],
    _typing: Option<Subscription>,
    _history: [Interceptor; 4],
}

thread_local! {
    static FILTER: RefCell<Option<Active>> = const { RefCell::new(None) };
}

fn configure(options: Options) -> Result<(), String> {
    let Some(rules) = Rules::parse(&options.users, &options.included, &options.excluded)? else {
        FILTER.set(None);
        return Ok(());
    };
    FILTER.with_borrow_mut(|current| {
        if let Some(active) = current {
            active.rules = rules;
            active.reply = options.reply;
            return Ok(());
        }
        let all = Filter { channel: None, guild: None, author: None };
        *current = Some(Active {
            rules,
            reply: options.reply,
            _events: [
                intercept(CREATE, Event::MessageCreate.name(), all).map_err(|e| e.name().to_owned())?,
                intercept(UPDATE, Event::MessageUpdate.name(), all).map_err(|e| e.name().to_owned())?,
            ],
            _typing: intercept(TYPING, Event::TypingStart.name(), all).ok(),
            _history: [Api::Messages, Api::Message, Api::Pins, Api::Search].map(|api| {
                intercept_responses(HISTORY, &Route { method: Some(Method::Get), endpoint: api.into() })
            }),
        });
        Ok(())
    })
}

fn account() -> Option<u64> {
    let selected = foreground_user()?;
    (selected != 0 && current_user() == Some(selected)).then_some(selected)
}

// Preserve the cursor for history pagination. Never change outgoing messages,
// Discord relationships, or the user's own reply to a locally hidden person.
fn conceal(message: &Message) {
    if message.set_content("[Message masqué localement]").is_err() { return; }
    let json = message.json();
    for field in ["attachments", "embeds", "components", "sticker_items", "stickers", "message_snapshots"] {
        if json.get(field).is_some() { json.set(field, "[]"); }
    }
    for field in ["poll", "referenced_message"] {
        json.remove(field);
    }
}

fn apply(active: &Active, message: &Message, owner: u64, channel: u64, guild: Option<u64>, created: bool) -> Verdict {
    let rules = &active.rules;
    if channel == 0 || message.channel() != Some(channel)
        || guild.zip(message.guild()).is_some_and(|(outer, inner)| outer != inner)
        || !rules.enabled_in(message.guild().or(guild))
    {
        return Verdict::Keep;
    }
    let hidden = |m: &Message| rules.hidden(owner, m.author().and_then(|a| a.id()));
    if hidden(message) {
        if created { return Verdict::Drop; }
        conceal(message);
    } else if let Some(reference) = message.referenced()
        && reference.channel() == Some(channel) && hidden(&reference)
        && reference.guild().zip(message.guild().or(guild)).is_none_or(|(a, b)| a == b)
    {
        conceal(&reference);
        let json = message.json();
        let kind = json.get("type").and_then(|v| v.unsigned());
        if active.reply == Reply::Hidden && rules::detachable(kind, message.reply_to(), reference.id())
            && json.set("type", "0")
        {
            json.remove("referenced_message");
            json.remove("message_reference");
        }
    }
    Verdict::Keep
}

struct MidnightcordClientSideBlock;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [rewrite, discord_write],
    settings: Options,
    description: "Masque les messages et l’indicateur de saisie de certaines personnes sur cet appareil sans modifier tes relations Discord.",
    version: "0.1.0",
    author: "Midnightcord, port de ClientSideBlock par Samwich et KamiRu",
)]
impl Plugin for MidnightcordClientSideBlock {
    async fn init() -> Result<(), String> {
        configure(Options::load())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(error) = configure(options) {
            toast(&format!("Masquage inchangé. {error}"));
        }
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if tag == TYPING {
            let typist = payload.json().get("user_id").and_then(|id| id.text()).and_then(|id| id.parse::<u64>().ok());
            return FILTER.with_borrow(|current| match (current, account()) {
                (Some(active), Some(owner)) if typist.is_some() && active.rules.enabled_in(payload.guild())
                    && active.rules.hidden(owner, typist) => Verdict::Drop,
                _ => Verdict::Keep,
            });
        }
        let (Some(owner), Some(channel), Some(message)) = (account(), payload.channel(), payload.message())
            else { return Verdict::Keep };
        FILTER.with_borrow(|current| {
            let Some(active) = current else { return Verdict::Keep };
            apply(active, &message, owner, channel, payload.guild(), tag == CREATE)
        })
    }

    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if tag != HISTORY || request.method != Method::Get || status != 200 { return None; }
        let owner = account()?;
        FILTER.with_borrow(|current| {
            let Some(active) = current else { return };
            for message in body.messages().into_iter().take(500) {
                // Guild-wide search has no channel in the route. Require
                // each result to confirm its own server before using it.
                let channel = request.channel.or_else(|| {
                    if request.guild.is_some() && message.guild() == request.guild { message.channel() } else { None }
                });
                if let Some(channel) = channel && account() == Some(owner) {
                    apply(active, &message, owner, channel, request.guild, false);
                }
            }
        });
        None
    }
}
