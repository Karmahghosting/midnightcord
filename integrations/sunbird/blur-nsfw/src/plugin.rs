/*
 * Midnightcord port of the BlurNSFW plugin.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::cell::RefCell;

use exports::sunbird::plugin::rewrite_handler::Verdict;
use policy::{ChannelPolicy, preview_attachment, spoiler_text, standalone_url};
use sunbird::plugin::{
    entities::{AttachmentFlags, Message},
    gateway::{Filter, Payload, Subscription, subscribe},
    host::current_user,
    json::{Kind, Value},
    rewrite::intercept,
};
use sunbird_sdk::Event;

const MAX_READY_GUILDS: usize = 256;
const MAX_GUILD_CHANNELS: usize = 1_000;
const MAX_MEDIA: usize = 20;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "enabled",
        title = "Masquer les aperçus des salons NSFW",
        description = "Utilise les spoilers natifs sur les nouveaux aperçus. Clique sur un aperçu pour l’afficher.",
        default = false
    )]
    enabled: bool,
    #[setting(
        key = "blurAllChannels",
        title = "Masquer les aperçus dans tous les salons",
        description = "Étend le masquage aux salons ordinaires et aux messages privés.",
        default = false
    )]
    all: bool,
}

#[derive(Clone, Copy, sunbird_sdk::Tag)]
enum Hook {
    Message,
    Ready,
    GuildCreate,
    GuildDelete,
    ChannelUpdate,
    ChannelDelete,
}

thread_local! {
    static POLICY: RefCell<ChannelPolicy> = RefCell::new(ChannelPolicy::default());
    static HOOKS: RefCell<Vec<Subscription>> = const { RefCell::new(Vec::new()) };
}

fn account() -> Option<u64> {
    current_user().filter(|&id| id != 0)
}

fn snowflake(value: &Value, key: &str) -> Option<u64> {
    let text = value.get(key)?.text()?;
    if text.len() > 20 || text.starts_with('0') || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn channel(policy: &mut ChannelPolicy, value: &Value, parent: Option<u64>) {
    let Some(id) = snowflake(value, "id") else { return };
    let guild_id = snowflake(value, "guild_id");
    if value.get("guild_id").is_some_and(|field| field.kind() != Kind::Null && guild_id.is_none())
        || parent.is_some_and(|parent| guild_id.is_some_and(|guild| guild != parent))
    {
        return;
    }
    let kind = match value.get("type") {
        None => None,
        Some(kind) if kind.kind() == Kind::Number => match kind.unsigned() {
            Some(kind) => Some(kind),
            None => return,
        },
        Some(_) => return,
    };
    let restricted = value.get("nsfw").and_then(|field| field.boolean());
    policy.record(id, guild_id.or(parent), kind, restricted);
}

fn guild(policy: &mut ChannelPolicy, value: &Value) {
    let Some(id) = snowflake(value, "id") else { return };
    let Some(channels) = value.get("channels").filter(|list| list.kind() == Kind::Array) else { return };
    policy.remove_guild(id);
    for row in channels.items().into_iter().take(MAX_GUILD_CHANNELS) {
        channel(policy, &row, Some(id));
    }
}

fn conceal_attachments(message: &Message) {
    for attachment in message.attachments().into_iter().take(MAX_MEDIA) {
        let flags = attachment.flags();
        if !flags.contains(AttachmentFlags::IS_SPOILER)
            && preview_attachment(attachment.content_type().as_deref(), attachment.filename().as_deref())
        {
            let _ = attachment.set_flags(flags | AttachmentFlags::IS_SPOILER);
        }
    }
}

fn conceal_embed_link(message: &Message) {
    let Some(content) = message.content() else { return };
    let Some(url) = standalone_url(&content) else { return };
    let shows_preview = message.embeds().into_iter().take(MAX_MEDIA).any(|embed| {
        embed.url().as_deref() == Some(url)
            && (matches!(embed.kind().as_deref(), Some("image" | "video" | "gif" | "gifv"))
                || embed.image().is_some() || embed.video().is_some() || embed.thumbnail().is_some())
    });
    if shows_preview {
        let _ = message.set_content(&spoiler_text(&content, url));
    }
}

struct MidnightcordBlurNsfw;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway, rewrite],
    settings: Options,
    tags: Hook,
    description: "Masque les nouveaux aperçus des salons NSFW derrière les spoilers natifs.",
    version: "0.1.0",
    author: "Midnightcord, port de BlurNSFW",
)]
impl Plugin for MidnightcordBlurNsfw {
    async fn init() -> Result<(), String> {
        let all = Filter { channel: None, guild: None, author: None };
        let mut hooks = vec![
            intercept(Hook::Message.into(), Event::MessageCreate.name(), all)?,
            intercept(Hook::Message.into(), Event::MessageUpdate.name(), all)?,
            subscribe(Hook::ChannelUpdate.into(), Event::ChannelCreate.name(), all)?,
            subscribe(Hook::ChannelUpdate.into(), Event::ChannelUpdate.name(), all)?,
        ];
        for (hook, event) in [
            (Hook::Ready, Event::Ready),
            (Hook::GuildCreate, Event::GuildCreate),
            (Hook::GuildDelete, Event::GuildDelete),
            (Hook::ChannelDelete, Event::ChannelDelete),
        ] {
            hooks.extend(subscribe(hook.into(), event.name(), all).ok());
        }
        POLICY.with_borrow_mut(|policy| policy.reset(account()));
        HOOKS.set(hooks);
        Ok(())
    }

    async fn account_switched(_user: u64) {
        POLICY.with_borrow_mut(|policy| policy.reset(account()));
    }

    async fn gateway_event(tag: Hook, payload: &Payload) {
        let current = account();
        POLICY.with_borrow_mut(|policy| {
            if !policy.observe_account(current) {
                return;
            }
            let value = payload.json();
            if current != account() {
                policy.reset(account());
                return;
            }
            match tag {
                Hook::Ready => {
                    if value.get("user").and_then(|user| snowflake(&user, "id")) != current {
                        return;
                    }
                    policy.reset(current);
                    if let Some(guilds) = value.get("guilds") {
                        for row in guilds.items().into_iter().take(MAX_READY_GUILDS) {
                            guild(policy, &row);
                        }
                    }
                }
                Hook::GuildCreate => guild(policy, &value),
                Hook::GuildDelete => {
                    if let Some(id) = snowflake(&value, "id") {
                        policy.remove_guild(id);
                    }
                }
                Hook::ChannelUpdate => channel(policy, &value, None),
                Hook::ChannelDelete => {
                    if let Some(id) = snowflake(&value, "id") {
                        policy.remove_channel(id, snowflake(&value, "guild_id"));
                    }
                }
                Hook::Message => {}
            }
        });
    }

    fn rewrite(_tag: Hook, payload: &Payload) -> Verdict {
        let options = Options::load();
        if !options.enabled {
            return Verdict::Keep;
        }
        let current = account();
        let Some(channel) = payload.channel() else { return Verdict::Keep };
        let guild = payload.guild();
        let eligible = POLICY.with_borrow_mut(|policy| {
            policy.observe_account(current) && policy.conceal(channel, guild, options.all)
        });
        if eligible && current == account() && let Some(message) = payload.message() {
            conceal_attachments(&message);
            conceal_embed_link(&message);
        }
        Verdict::Keep
    }
}
