/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell as StateCell, RefCell};

use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{defer, sleep},
    stores::Cell,
    ui::{Piece, Rendered, current_place, decorate},
};
use sunbird_sdk::{Decoration, Event};

use crate::rendered_message_cache::{Cache, Scope, fill};

const BADGE: u32 = 1;
const READ: u32 = 2;
const GUILD: u32 = 3;
const REFRESH: u32 = 4;
const GUILD_UPDATE: &str = "GUILD_UPDATE";
const REFRESH_AFTER_MS: u32 = 45_000;
const MIN_ID: u64 = 10_000_000_000_000_000;
const SQL: &str = concat!(include_str!("../../rendered-message-scope.sql"), include_str!("cache.sql"));

thread_local! {
    static CACHE: RefCell<Cache<()>> = RefCell::default();
    static SUBSCRIPTIONS: RefCell<Vec<Subscription>> = const { RefCell::new(Vec::new()) };
    static REFRESH_SCOPE: StateCell<Option<Scope>> = const { StateCell::new(None) };
    static NEEDS_POLLING: StateCell<bool> = const { StateCell::new(false) };
    static WAITING: StateCell<bool> = const { StateCell::new(false) };
}

fn decode(row: &[Cell]) -> Option<(u64, Option<()>)> {
    let [Cell::Text(id)] = row else { return None; };
    let value = id.parse::<u64>().ok().filter(|&value| value >= MIN_ID)?;
    Some((value, Some(())))
}

fn refresh() {
    REFRESH_SCOPE.set(None);
    CACHE.with_borrow_mut(|cache| cache.refresh(true));
}

struct MidnightcordForceOwnerCrown;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Ajoute une couronne aux messages du propriétaire du serveur affiché.",
    author: "Midnightcord, port de ForceOwnerCrown par D3SOX et Nickyux",
    version: "0.1.0",
)]
impl Plugin for MidnightcordForceOwnerCrown {
    async fn init() -> Result<(), String> {
        let decoration = decorate(BADGE, Decoration::MessageHeader.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        let filter = Filter { channel: None, guild: None, author: None };
        let update = subscribe(GUILD, GUILD_UPDATE, filter).ok();
        NEEDS_POLLING.set(update.is_none());
        let subscriptions = [Event::GuildCreate, Event::GuildDelete].into_iter()
            .filter_map(|event| subscribe(GUILD, event.name(), filter).ok()).chain(update).collect();
        SUBSCRIPTIONS.set(subscriptions);
        CACHE.with_borrow_mut(|cache| cache.decoration = Some(decoration));
        Ok(())
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if tag != BADGE || id < MIN_ID { return None; }
        let scope = Scope::foreground()?;
        if NEEDS_POLLING.get() {
            REFRESH_SCOPE.set(Some(scope));
            if !WAITING.replace(true) { defer(REFRESH, 0); }
        }
        let (mark, ticket) = CACHE.with_borrow_mut(|cache| cache.lookup(scope, id));
        if let Some(ticket) = ticket { defer(READ, ticket); }
        mark?;
        Some(Rendered { pieces: vec![Piece {
            text: "♛ Propriétaire du serveur".to_owned(), color: None, icons: Vec::new(),
        }], tint: None })
    }

    async fn account_switched(_user: u64) {
        refresh();
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if tag != GUILD || Scope::foreground().is_none() { return; }
        let Some(guild) = payload.guild().or_else(|| payload.id()).filter(|&id| id >= MIN_ID)
        else { return; };
        if current_place().guild.is_none_or(|current| current == guild) { refresh(); }
    }

    async fn deferred(tag: u32, ticket: u64) {
        match tag {
            READ => fill(&CACHE, tag, ticket, SQL, decode).await,
            REFRESH => {
                sleep(REFRESH_AFTER_MS).await;
                WAITING.set(false);
                if REFRESH_SCOPE.take().is_some_and(|scope| Scope::foreground() == Some(scope)) {
                    refresh();
                }
            }
            _ => {}
        }
    }
}
