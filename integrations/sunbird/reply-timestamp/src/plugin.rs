/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use crate::{
    rendered_message_cache::{Cache, Scope, fill},
    timestamps::{format_reply, parse_timestamp},
};
use sunbird::plugin::{
    host::{defer, local_offset},
    stores::Cell,
    ui::{Piece, Rendered, decorate},
};
use sunbird_sdk::Decoration;

const BADGE: u32 = 1;
const READ_CACHE: u32 = 2;
const SQL: &str = concat!(include_str!("../../rendered-message-scope.sql"), include_str!("cache.sql"));

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "showReplyTimestamp", title = "Afficher l’heure du message cité", default = true)]
    enabled: bool,
}

#[derive(Clone, Copy)]
struct Times {
    reply: u64,
    original: u64,
}

thread_local! {
    static CACHE: RefCell<Cache<Times>> = RefCell::default();
}

fn decode(row: &[Cell]) -> Option<(u64, Option<Times>)> {
    let [Cell::Text(id), Cell::Text(reply), Cell::Text(original)] = row else { return None; };
    let id = id.parse::<u64>().ok().filter(|id| *id >= 10_000_000_000_000_000)?;
    let times = parse_timestamp(reply).zip(parse_timestamp(original)).map(|(reply, original)| Times { reply, original });
    Some((id, times))
}

struct MidnightcordReplyTimestamp;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Affiche l’heure du message cité à partir du cache local du salon actif.",
    author: "Midnightcord, port de ReplyTimestamp par Kyuuhachi",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordReplyTimestamp {
    async fn init() -> Result<(), String> {
        let decoration = decorate(BADGE, Decoration::MessageContentMarkup.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        CACHE.with_borrow_mut(|cache| cache.decoration = Some(decoration));
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        CACHE.with_borrow_mut(|cache| cache.refresh(!options.enabled));
    }

    async fn account_switched(_user: u64) {
        CACHE.with_borrow_mut(|cache| cache.refresh(true));
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if tag != BADGE || id < 10_000_000_000_000_000 || !Options::load().enabled { return None; }
        let scope = Scope::foreground()?;
        let (times, ticket) = CACHE.with_borrow_mut(|cache| cache.lookup(scope, id));
        if let Some(ticket) = ticket { defer(READ_CACHE, ticket); }
        let Times { original, reply } = times?;
        let label = format_reply(original, reply, local_offset(original), local_offset(reply))?;
        Some(Rendered { pieces: vec![Piece { text: label, color: None, icons: Vec::new() }], tint: None })
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag == READ_CACHE { fill(&CACHE, tag, ticket, SQL, decode).await; }
    }
}
