/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::rewrite_handler::Verdict;
use policy::{Decision, Message, Relationships, Rules, State, Ticket, snowflake};
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::{Body, MessageFlags},
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, foreground_user, sleep},
    json::{Kind, Value},
    rewrite::intercept,
    stores::{Cell, sql},
    ui::toast,
};
use sunbird_sdk::{Api, Event};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "alsoHideIgnoredUsers", title = "Masquer aussi les utilisateurs ignorés", default = true)]
    ignored: bool,
    #[setting(
        key = "disableNotifications", title = "Rendre silencieux les messages filtrés laissés visibles",
        description = "Applique le mode silencieux local aux nouveaux messages conservés par les exceptions. Sans effet sur les notifications envoyées séparément.",
        default = false
    )]
    disable_notifications: bool,
    #[setting(key = "allowAutoModMessages", title = "Conserver les messages AutoMod", default = true)]
    allow_automod: bool,
    #[setting(
        key = "hideBlockedUserReplies", title = "Masquer les réponses aux utilisateurs filtrés",
        description = "Nécessite le message cité dans les données reçues.", default = false
    )]
    replies: bool,
    #[setting(
        key = "defaultHideUsers", title = "Masquer les utilisateurs filtrés par défaut",
        description = "Si désactivé, seuls les utilisateurs filtrés dans les exceptions sont masqués.",
        default = true
    )]
    hide_by_default: bool,
    #[setting(
        key = "overrideUsers", title = "Exceptions",
        description = "Identifiants séparés par des virgules. Inverse le choix par défaut uniquement pour les comptes bloqués ou ignorés.",
        default = ""
    )]
    exceptions: String,
}

const MESSAGE: u32 = 1;
const READY: u32 = 2;
const CHANGE: u32 = 3;
const REMOVE: u32 = 4;
const HISTORY: u32 = 5;
const LOAD: u32 = 6;

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
    static RULES: RefCell<Option<Rules>> = const { RefCell::new(None) };
    static EVENTS: RefCell<Vec<Subscription>> = const { RefCell::new(Vec::new()) };
    static HISTORY_GET: RefCell<Option<Interceptor>> = const { RefCell::new(None) };
}

fn configure(options: Options) {
    let rules = policy::exceptions(&options.exceptions).map(|exceptions| Rules {
        ignored: options.ignored,
        disable_notifications: options.disable_notifications,
        allow_automod: options.allow_automod,
        replies: options.replies,
        hide_by_default: options.hide_by_default,
        exceptions,
    });
    if rules.is_none() {
        toast("Filtre suspendu. Vérifie la liste des exceptions (8 Kio maximum).");
    }
    RULES.set(rules);
}

fn account() -> Option<u64> {
    policy::account(current_user(), foreground_user())
}

fn active() -> Option<u64> {
    let selected = account();
    STATE.with_borrow_mut(|state| {
        if state.owner() != selected {
            if let Some(ticket) = state.reset(selected) {
                defer(LOAD, ticket.revision);
            }
            return None;
        }
        selected.filter(|&owner| state.active(owner))
    })
}

fn id(value: &Value, key: &str) -> Option<u64> {
    snowflake(&value.get(key)?.text()?)
}

async fn read(owner: u64) -> Option<Relationships> {
    let rows = sql(include_str!("relationships.sql").to_owned(), vec![owner.to_string()]).await.ok()?;
    policy::snapshot(owner, rows.rows.iter().map(|row| match row.as_slice() {
        [Cell::Text(id), Cell::Integer(flags)] => Some((id.as_str(), *flags)),
        _ => None,
    }))
}

async fn load(ticket: Ticket, change: Option<(u64, u8)>) {
    // Relationship dispatches have no account field. They only invalidate or
    // narrow the result. A new block must be verified by the selected store.
    if change.is_some() {
        sleep(180).await;
    }
    for delay in [0, 650] {
        if delay != 0 {
            sleep(delay).await;
        }
        if !STATE.with_borrow(|s| s.current(ticket, account())) {
            return;
        }
        if let Some(mut rows) = read(ticket.owner).await {
            if let Some((id, allowed)) = change {
                if delay == 0 && rows.contains_key(&id) != (allowed != 0) {
                    continue;
                }
                policy::restrict(&mut rows, id, allowed);
            }
            STATE.with_borrow_mut(|s| s.complete(ticket, account(), rows));
            return;
        }
    }
    STATE.with_borrow_mut(|s| s.complete(ticket, account(), Relationships::new()));
}

async fn refresh(selected: Option<u64>) {
    let ticket = STATE.with_borrow_mut(|s| s.reset(selected));
    if let Some(ticket) = ticket {
        load(ticket, None).await;
    }
}

fn describe(message: &Value, channel: u64) -> Option<Message> {
    if channel == 0 || id(message, "channel_id")? != channel {
        return None;
    }
    let author = message.get("author")?;
    let bot = author.get("bot").and_then(|v| v.boolean()) == Some(true);
    let kind = message.get("type")?;
    if kind.kind() != Kind::Number {
        return None;
    }
    let interaction = if bot {
        ["interaction_metadata", "interaction"].iter().find_map(|key| {
            id(&message.get(key)?.get("user")?, "id")
        })
    } else {
        None
    };
    let reply_to = message.get("referenced_message").and_then(|reference| {
        let target = id(&message.get("message_reference")?, "message_id")?;
        if id(&reference, "id")? != target {
            return None;
        }
        id(&reference.get("author")?, "id")
    });
    Some(Message {
        author: id(&author, "id")?,
        kind: kind.unsigned()?,
        bot,
        interaction,
        reply_to,
    })
}

fn decision(owner: u64, message: &Value, channel: u64) -> Decision {
    let Some(message) = describe(message, channel) else { return Decision::Show };
    RULES.with_borrow(|rules| rules.as_ref().map_or(Decision::Show, |rules| {
        STATE.with_borrow(|state| state.decision(owner, rules, message))
    }))
}

fn placeholder(message: &Value) {
    // Never shorten a history page or move its pagination anchors.
    if !message.set("content", r#""Message masqué.""#) {
        return;
    }
    message.set("type", "0");
    message.set("mention_everyone", "false");
    for key in ["mentions", "mention_roles", "mention_channels", "attachments", "embeds",
        "sticker_items", "stickers", "components", "message_snapshots", "reactions"]
    {
        if message.get(key).is_some() {
            message.set(key, "[]");
        }
    }
    for key in ["poll", "interaction", "interaction_metadata", "referenced_message",
        "message_reference", "thread", "activity", "application", "resolved"]
    {
        message.remove(key);
    }
}

struct MidnightcordNoBlockedMessages;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [gateway, rewrite, discord_write],
    settings: Options,
    description: "Ignore les nouveaux messages des comptes bloqués et remplace leur contenu dans l’historique chargé.",
    author: "Midnightcord, NoBlockedMessages par rushii, Samu, jamesbt365, Elvyra et Etorix",
    version: "0.1.0",
)]
impl Plugin for MidnightcordNoBlockedMessages {
    async fn init() -> Result<(), String> {
        configure(Options::load());
        let all = Filter { channel: None, guild: None, author: None };
        let mut events = Vec::new();
        for event in [Event::MessageCreate, Event::MessageUpdate] {
            events.push(intercept(MESSAGE, event.name(), all).map_err(|e| e.name().to_owned())?);
        }
        for (tag, event) in [
            (CHANGE, Event::RelationshipAdd), (CHANGE, Event::RelationshipUpdate),
            (REMOVE, Event::RelationshipRemove),
        ] {
            events.push(subscribe(tag, event.name(), all).map_err(|e| e.name().to_owned())?);
        }
        events.extend(subscribe(READY, Event::Ready.name(), all).ok());
        EVENTS.set(events);
        HISTORY_GET.set(Some(intercept_responses(HISTORY, &Route {
            method: Some(Method::Get),
            endpoint: Api::Messages.into(),
        })));
        refresh(account()).await;
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        configure(options);
    }

    async fn account_switched(user: u64) {
        refresh(account().filter(|&id| id == user)).await;
    }

    async fn deferred(tag: u32, revision: u64) {
        if tag == LOAD && let Some(owner) = account() {
            load(Ticket { owner, revision }, None).await;
        }
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        let Some(owner) = account() else {
            STATE.with_borrow_mut(|state| state.reset(None));
            return;
        };
        let value = payload.json();
        if tag == READY {
            if value.get("user").and_then(|user| id(&user, "id")) == Some(owner) {
                refresh(Some(owner)).await;
            }
            return;
        }
        let subject = id(&value, "id").or_else(|| id(&value.get("user")?, "id"));
        let Some(subject) = subject else {
            refresh(Some(owner)).await;
            return;
        };
        let mut allowed = 0;
        if tag == CHANGE {
            if value.get("type").is_none_or(|v| v.unsigned() == Some(2)) {
                allowed |= policy::BLOCKED;
            }
            if value.get("user_ignored").is_none_or(|v| v.boolean() == Some(true)) {
                allowed |= policy::IGNORED;
            }
        }
        let ticket = STATE.with_borrow_mut(|s| s.invalidate(owner, subject, allowed));
        load(ticket, Some((subject, allowed))).await;
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if tag == MESSAGE && let Some(owner) = active() && let Some(channel) = payload.channel() {
            let json = payload.json();
            let action = decision(owner, &json, channel);
            if account() != Some(owner) { return Verdict::Keep; }
            if action == Decision::Hide { return Verdict::Drop; }
            if action == Decision::Quiet && payload.event() == Event::MessageCreate.name()
                && json.get("flags").is_none_or(|v| v.kind() == Kind::Number && v.unsigned().is_some())
                && let Some(message) = payload.message()
            {
                let _ = message.set_flags(message.flags() | MessageFlags::SUPPRESS_NOTIFICATIONS);
            }
        }
        Verdict::Keep
    }

    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if tag != HISTORY || request.method != Method::Get || status != 200 {
            return None;
        }
        let owner = active()?;
        let channel = request.channel?;
        let list = body.json()?;
        if list.kind() == Kind::Array {
            for message in list.items().into_iter().take(100) {
                if decision(owner, &message, channel) == Decision::Hide && account() == Some(owner) {
                    placeholder(&message);
                }
            }
        }
        None
    }
}
