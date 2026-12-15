/* Midnightcord port of BetterGifAltText by Ven. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::{cache::{Cache, Invalidate, Scope}, captions::caption};
use std::cell::RefCell;
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, sleep},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    stores::find_message,
    ui::{Decorator, Piece, Rendered, current_place, decorate},
};
use sunbird_sdk::{Decoration, Event};

const SHOW: &str = "betterGifAltTextEnabled";
const LABEL: u32 = 1;
const READ: u32 = 2;
const WATCH: u32 = 3;
const MIN_ID: u64 = 10_000_000_000_000_000;
const MAX_MESSAGE_BYTES: usize = 256 * 1024;
const CACHE_RETRY_MS: u32 = 125;

thread_local! {
    static CACHE: RefCell<Cache> = RefCell::default();
    static DRAWING: RefCell<Option<Decorator>> = const { RefCell::new(None) };
    static SUBSCRIPTIONS: RefCell<Vec<Subscription>> = const { RefCell::new(Vec::new()) };
}

fn enabled() -> bool { matches!(get(SHOW), Value::Switch(true)) }

fn foreground() -> Option<Scope> {
    let account = current_user().filter(|&id| id >= MIN_ID)?;
    let place = current_place();
    let channel = place.channel.filter(|&id| id >= MIN_ID)?;
    if current_user() != Some(account) || place.guild.is_some_and(|id| id < MIN_ID) { return None; }
    Some(Scope { account, channel, guild: place.guild })
}

fn redraw(id: Option<u64>) {
    DRAWING.with_borrow(|slot| {
        if let Some(drawing) = slot { drawing.invalidate(id); }
    });
}

fn visible_caption(scope: Scope, id: u64, message: &Message) -> Option<String> {
    if message.id() != Some(id)
        || message.channel() != Some(scope.channel)
        || scope.guild.zip(message.guild()).is_some_and(|(active, seen)| active != seen)
        || message.flags().intersects(
            MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
                | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HAS_SNAPSHOT
                | MessageFlags::HIDDEN_SUSPENDED_USER | MessageFlags::IS_COMPONENTS_V2,
        )
    {
        return None;
    }
    let value = message.json().to_text();
    if value.len() > MAX_MESSAGE_BYTES { return None; }
    caption(&serde_json::from_str(&value).ok()?)
}

fn current(ticket: u64, scope: Scope) -> bool {
    if enabled() && foreground() == Some(scope) {
        return CACHE.with_borrow(|cache| cache.still_current(ticket, scope));
    }
    CACHE.with_borrow_mut(|cache| cache.abandon(ticket, scope));
    false
}

fn hide(scope: Scope, id: u64) {
    match CACHE.with_borrow_mut(|cache| cache.hide_changed(scope, id)) {
        Invalidate::Nothing => {}
        Invalidate::One => redraw(Some(id)),
        Invalidate::All => redraw(None),
    }
}

struct MidnightcordBetterGifAltText;

#[sunbird_sdk::plugin(
    grants: [gateway],
    platform: "desktop",
    description: "Ajoute sous les GIF visibles un libellé à partir du nom du média.",
    version: "0.1.0",
    author: "Midnightcord, port de BetterGifAltText par Ven",
    enabled: false,
    min_sunbird: "2026.12.11.0121",
)]
impl Plugin for MidnightcordBetterGifAltText {
    async fn init() -> Result<(), String> {
        define(&[Spec {
            key: SHOW.to_owned(), title: "Afficher un libellé descriptif pour les GIF".to_owned(),
            description: None, kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
        }]);
        let subscriptions = [Event::MessageUpdate, Event::MessageDelete, Event::MessageDeleteBulk]
            .into_iter().map(|event| subscribe(WATCH, event.name(), Filter { channel: None, guild: None, author: None })
                .map_err(|error| error.name().to_owned()))
            .collect::<Result<Vec<_>, _>>()?;
        let drawing = decorate(LABEL, Decoration::MessageContent.name(), 0).map_err(|error| error.name().to_owned())?;
        DRAWING.set(Some(drawing));
        SUBSCRIPTIONS.set(subscriptions);
        Ok(())
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if tag != LABEL || id < MIN_ID || !enabled() { return None; }
        let scope = foreground()?;
        let (label, ticket) = CACHE.with_borrow_mut(|cache| cache.lookup(scope, id));
        if let Some(ticket) = ticket { defer(READ, ticket); }
        let text = label?;
        if foreground() != Some(scope) { return None; }
        Some(Rendered { pieces: vec![Piece { text, color: None, icons: Vec::new() }], tint: None })
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag != READ { return; }
        let Some((scope, ids)) = CACHE.with_borrow(|cache| cache.work(ticket)) else { return; };
        let mut results = Vec::new();
        let mut missing = Vec::new();
        for id in ids {
            if !current(ticket, scope) { return; }
            let result = find_message(id).await;
            if !current(ticket, scope) { return; }
            if let Some(message) = result { results.push((id, visible_caption(scope, id, &message))); }
            else { missing.push(id); }
        }
        if !missing.is_empty() {
            sleep(CACHE_RETRY_MS).await;
            for id in missing {
                if !current(ticket, scope) { return; }
                let result = find_message(id).await;
                if !current(ticket, scope) { return; }
                results.push((id, result.as_ref().and_then(|message| visible_caption(scope, id, message))));
            }
        }
        let (redraw_ids, next) = CACHE.with_borrow_mut(|cache| cache.finish(ticket, scope, results));
        for id in redraw_ids { redraw(Some(id)); }
        if let Some(ticket) = next { defer(READ, ticket); }
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if tag != WATCH || !enabled() { return; }
        let Some(scope) = foreground() else { return; };
        if payload.channel() != Some(scope.channel)
            || scope.guild.zip(payload.guild()).is_some_and(|(active, seen)| active != seen)
        {
            return;
        }
        if payload.event() == Event::MessageDeleteBulk.name() {
            let Some(ids) = payload.json().get("ids") else { return; };
            for id in ids.items().into_iter().take(100).filter_map(|id| id.text()?.parse::<u64>().ok()).filter(|&id| id >= MIN_ID) {
                hide(scope, id);
            }
        } else if let Some(id) = payload.id().filter(|&id| id >= MIN_ID) {
            hide(scope, id);
        }
    }

    async fn setting_changed(_key: String, _value: Value) {
        CACHE.with_borrow_mut(|cache| cache.reset(None));
        redraw(None);
    }

    async fn account_switched(_user: u64) {
        CACHE.with_borrow_mut(|cache| cache.reset(None));
        redraw(None);
    }
}
