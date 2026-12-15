/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use sunbird::plugin::{
    entities::{Message, MessageFlags},
    host::current_user,
    json::{Kind, Value},
    stores::{Cell as SqlCell, sql},
    types::Icon,
    ui::{Action, Choice, MessageAction, add_message_action, copy, current_place, toast},
};

use crate::{
    links::{Evidence, Location, MIN_ID, evidence},
    message_menu_scope::Selection,
};

const MENU: u32 = 1;
const CACHE: &str = concat!(include_str!("../../rendered-message-scope.sql"), include_str!("cache.sql"));

#[derive(Clone, Copy, PartialEq, Eq)]
struct Target {
    scope: Selection,
    channel_type: Option<u8>,
    evidence: Evidence,
}

thread_local! {
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
    static REVISION: Cell<u64> = const { Cell::new(0) };
}

fn false_or_unset(value: Option<Value>) -> bool {
    value.is_none_or(|value| value.kind() == Kind::Null || value.boolean() == Some(false))
}

fn selected(message: &Message) -> Option<Target> {
    let account = current_user()?;
    let place = current_place();
    let scope = Selection::new(
        Some(account), place.channel, place.guild, message.channel(), message.guild(), message.id(),
    )?;
    if scope.channel < MIN_ID || scope.message < MIN_ID || message.flags().intersects(
        MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
            | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HAS_SNAPSHOT
            | MessageFlags::HIDDEN_SUSPENDED_USER,
    ) {
        return None;
    }
    let json = message.json();
    if json.kind() != Kind::Object
        || ["deleted", "hidden", "redacted", "unavailable", "tombstone", "tombstoned"]
            .into_iter().any(|key| !false_or_unset(json.get(key)))
        || json.get("deleted_at").is_some_and(|value| value.kind() != Kind::Null)
    {
        return None;
    }
    // Missing channel metadata is common in message menu snapshots. It is not proof of a DM.
    let channel_type = match json.get("channel_type") {
        Some(kind) if kind.kind() != Kind::Null => Some(u8::try_from(kind.unsigned()?).ok()?),
        _ => None,
    };
    let evidence = evidence(scope.guild, channel_type)?;
    (current_user() == Some(account)).then_some(Target { scope, channel_type, evidence })
}

async fn cached_location(target: Target) -> Option<Location> {
    let scope = target.scope;
    let result = sql(CACHE.to_owned(), vec![
        scope.account.to_string(), scope.channel.to_string(), String::new(),
        format!(r#"["{}"]"#, scope.message),
    ]).await.ok()?;
    let [row] = result.rows.as_slice() else { return None; };
    let [SqlCell::Text(guild)] = row.as_slice() else { return None; };
    Location::from_cache(guild, target.channel_type)
}

struct MidnightcordNormalizeMessageLinks;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Copie un lien discord.com depuis le menu d’un message.",
    author: "Midnightcord, port de NormalizeMessageLinks par bb010g",
    version: "0.1.0",
)]
impl Plugin for MidnightcordNormalizeMessageLinks {
    async fn init() -> Result<(), String> {
        let action = add_message_action(MENU, &MessageAction {
            row: Choice {
                label: "Copier le lien canonique".to_owned(),
                icon: Some(Icon::Mana("Link".to_owned())),
                danger: false,
            },
            priority: 0,
            conditional: true,
            children: Vec::new(),
        }).map_err(|error| error.name().to_owned())?;
        ACTION.set(Some(action));
        Ok(())
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        tag == MENU && selected(message).is_some()
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != MENU || child.is_some() { return; }
        let Some(target) = selected(message) else { return; };
        let ticket = REVISION.get().wrapping_add(1);
        REVISION.set(ticket);
        let location = match target.evidence {
            Evidence::Known(location) => Some(location),
            Evidence::NeedsCache => cached_location(target).await,
        };
        if REVISION.get() != ticket || selected(message) != Some(target) { return; }
        let Some(link) = location.and_then(|location| location.url(target.scope.channel, target.scope.message)) else {
            return toast("Ce message n’a pas pu être identifié dans le salon actif.");
        };
        copy(&link);
        toast("Lien du message copié.");
    }

    async fn account_switched(_user: u64) {
        REVISION.set(REVISION.get().wrapping_add(1));
    }
}
