/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use crate::{
    latency::{format_estimate, snowflake},
    rendered_message_cache::{Cache, Scope, fill},
};
use sunbird::plugin::{
    host::defer,
    stores::Cell,
    ui::{Piece, Rendered, decorate},
};
use sunbird_sdk::Decoration;

const BADGE: u32 = 1;
const READ_CACHE: u32 = 2;
const SQL: &str = concat!(include_str!("../../rendered-message-scope.sql"), include_str!("cache.sql"));

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "showDelay", title = "Afficher le délai d’envoi", default = true)]
    enabled: bool,
    #[setting(key = "latency", title = "Seuil du délai en secondes", default = 2.0)]
    latency: f64,
    #[setting(key = "detectDiscordKotlin", title = "Identifier les anciens clients Android", default = true)]
    detect_android: bool,
    #[setting(key = "showMillis", title = "Afficher les millisecondes", default = false)]
    show_millis: bool,
    #[setting(key = "ignoreSelf", title = "Masquer le délai de mes messages", default = false)]
    ignore_self: bool,
}

#[derive(Clone, Copy)]
struct Estimate {
    nonce: u64,
    author: u64,
}

thread_local! {
    static CACHE: RefCell<Cache<Estimate>> = RefCell::default();
}

fn decode(row: &[Cell]) -> Option<(u64, Option<Estimate>)> {
    let [Cell::Text(id), Cell::Text(nonce), Cell::Text(author)] = row else { return None; };
    let estimate = snowflake(nonce).zip(snowflake(author)).map(|(nonce, author)| Estimate { nonce, author });
    Some((snowflake(id)?, estimate))
}

struct MidnightcordMessageLatency;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Estime le délai d’envoi lorsqu’un message affiché contient un nonce compatible.",
    author: "Midnightcord, port de MessageLatency par arHSM",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordMessageLatency {
    async fn init() -> Result<(), String> {
        let decoration = decorate(BADGE, Decoration::MessageHeader.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        CACHE.with_borrow_mut(|state| state.decoration = Some(decoration));
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        CACHE.with_borrow_mut(|cache| cache.refresh(!options.enabled));
    }

    async fn account_switched(_user: u64) {
        CACHE.with_borrow_mut(|cache| cache.refresh(true));
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if tag != BADGE || id < 10_000_000_000_000_000 { return None; }
        let options = Options::load();
        if !options.enabled { return None; }
        let scope = Scope::foreground()?;
        let (estimate, ticket) = CACHE.with_borrow_mut(|state| state.lookup(scope, id));
        if let Some(ticket) = ticket { defer(READ_CACHE, ticket); }
        let estimate = estimate?;
        if options.ignore_self && estimate.author == scope.account { return None; }
        let label = format_estimate(id, estimate.nonce, options.latency, options.show_millis, options.detect_android)?;
        Some(Rendered { pieces: vec![Piece { text: label, color: None, icons: Vec::new() }], tint: None })
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag == READ_CACHE { fill(&CACHE, tag, ticket, SQL, decode).await; }
    }
}
