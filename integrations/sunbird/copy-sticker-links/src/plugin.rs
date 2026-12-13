/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use crate::message_menu_scope::Selection;
use crate::stickers::{MAX_STICKERS, Offer, Sticker};
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    host::current_user,
    json::{Kind, Value},
    ui::{Action, Choice, MessageAction, add_message_action, choose, copy, current_place, open_url, toast},
};

const MENU: u32 = 1;

thread_local! {
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
    static SHOWN: RefCell<Option<Offer>> = const { RefCell::new(None) };
    static REVISION: Cell<u64> = const { Cell::new(0) };
}

fn is_unmarked(value: Option<Value>) -> bool {
    value.is_none_or(|value| value.kind() == Kind::Null || value.boolean() == Some(false))
}

fn stickers(field: Option<Value>) -> Option<Option<Vec<Sticker>>> {
    let Some(value) = field else { return Some(None); };
    if value.kind() != Kind::Array { return None; }
    let items = value.items();
    if items.len() > MAX_STICKERS { return None; }
    let parsed = items.iter().map(|item| {
        if item.kind() != Kind::Object { return None; }
        let id = item.get("id")?.unsigned()?;
        let format = item.get("format_type")?;
        if format.kind() != Kind::Number { return None; }
        let name = item.get("name").and_then(|name| name.text()).unwrap_or_default();
        Sticker::new(id, format.unsigned()?, &name)
    }).collect::<Option<Vec<_>>>()?;
    Some(Some(parsed))
}

fn observe(message: &Message) -> Option<Offer> {
    let account = current_user()?;
    let place = current_place();
    let scope = Selection::new(Some(account), place.channel, place.guild, message.channel(), message.guild(), message.id())?;
    if message.flags().intersects(
        MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
            | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::IS_VOICE_MESSAGE | MessageFlags::HAS_SNAPSHOT
            | MessageFlags::IS_COMPONENTS_V2 | MessageFlags::HIDDEN_SUSPENDED_USER
    ) { return None; }
    let json = message.json();
    if json.kind() != Kind::Object { return None; }
    let keys = ["type", "flags", "deleted", "redacted", "deleted_at", "sticker_items", "stickers"].map(str::to_owned);
    let [kind, flags, deleted, redacted, deleted_at, primary, legacy] = json.fields(&keys).try_into().ok()?;
    if !kind.is_none_or(|kind: Value| kind.kind() == Kind::Number && matches!(kind.unsigned(), Some(0 | 19)))
        || !flags.is_none_or(|flags: Value| flags.kind() == Kind::Number && flags.unsigned().is_some_and(|flags| u32::try_from(flags).is_ok()))
        || !is_unmarked(deleted) || !is_unmarked(redacted)
        || deleted_at.is_some_and(|value: Value| value.kind() != Kind::Null)
    { return None; }
    let offer = Offer::new(scope, stickers(primary)?, stickers(legacy)?)?;
    (current_user() == Some(account)).then_some(offer)
}

fn choice(label: impl Into<String>) -> Choice {
    Choice { label: label.into(), icon: None, danger: false }
}

struct MidnightcordCopyStickerLinks;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    enabled: false,
    description: "Copie ou ouvre le lien d’un sticker dans le message affiché.",
    author: "Midnightcord, port de CopyStickerLinks par Ven et Byeoon",
    version: "0.1.0",
)]
impl Plugin for MidnightcordCopyStickerLinks {
    async fn init() -> Result<(), String> {
        let menu = add_message_action(MENU, &MessageAction {
            row: choice("Liens des stickers"), priority: 0, conditional: true,
            children: vec![choice("Copier le lien"), choice("Ouvrir le lien")],
        }).map_err(|error| error.name().to_owned())?;
        ACTION.set(Some(menu));
        Ok(())
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        if tag != MENU { return false; }
        let offer = observe(message);
        let visible = offer.is_some();
        REVISION.set(REVISION.get().wrapping_add(1));
        SHOWN.set(offer);
        visible
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != MENU || !matches!(child, None | Some(0 | 1)) { return; }
        let Some(offer) = SHOWN.take() else { return; };
        if observe(message).as_ref() != Some(&offer) { return; }
        let revision = REVISION.get();
        let selected = if offer.stickers.len() == 1 { Some(0) } else {
            let items = offer.stickers.iter().map(|sticker| choice(sticker.label())).collect::<Vec<_>>();
            choose(Some("Choisir un sticker".to_owned()), None, items).await
        };
        if REVISION.get() != revision { return; }
        let Some(sticker) = selected.and_then(|index| offer.confirm(observe(message).as_ref(), index as usize)) else { return; };
        let url = sticker.url();
        if child == Some(1) {
            if open_url(&url).is_err() { toast("Impossible d’ouvrir le lien du sticker."); }
        } else {
            copy(&url);
            toast("Lien du sticker copié.");
        }
    }

    async fn account_switched(_user: u64) {
        REVISION.set(REVISION.get().wrapping_add(1));
        SHOWN.set(None);
    }
}
