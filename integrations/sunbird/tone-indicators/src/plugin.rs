/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host::defer,
    settings::{Kind, Spec, Value, define, get},
    stores::Cell,
    ui::{Piece, Rendered, current_place, decorate},
};
use sunbird_sdk::{Decoration, Event};

use crate::{
    rendered_message_cache::{Cache, Scope, fill},
    rules::{Marks, Rules},
};

const DRAW: u32 = 1;
const READ: u32 = 2;
const UPDATE: u32 = 3;
const PREFIX: &str = "prefix";
const CUSTOM: &str = "customIndicators";
const MIN_ID: u64 = 10_000_000_000_000_000;
const SQL: &str = concat!(include_str!("../../rendered-message-scope.sql"), include_str!("content.sql"));

thread_local! {
    static CACHE: RefCell<Cache<Marks>> = RefCell::default();
    static RULES: RefCell<Option<Rules>> = const { RefCell::new(None) };
    static UPDATES: RefCell<Option<Subscription>> = const { RefCell::new(None) };
}

fn setting(key: &str) -> String {
    match get(key) {
        Value::Text(value) => value,
        _ => String::new(),
    }
}

fn configure() -> Result<(), String> {
    let rules = Rules::new(&setting(PREFIX), &setting(CUSTOM))
        .or_else(|_| Rules::new("/", ""))
        .map_err(|error| error.to_string())?;
    RULES.set(Some(rules));
    Ok(())
}

fn decode(row: &[Cell]) -> Option<(u64, Option<Marks>)> {
    let [Cell::Text(id), Cell::Text(content)] = row else { return None; };
    let id = id.parse::<u64>().ok().filter(|&value| value >= MIN_ID)?;
    // Only the marker indexes and capitalization are kept after the deferred read.
    let marks = RULES.with_borrow(|rules| rules.as_ref()?.find(content)).unwrap_or_default();
    Some((id, Some(marks)))
}

struct MidnightcordToneIndicators;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Explique les indicateurs de ton sous les messages visibles.",
    author: "Midnightcord, port de ToneIndicators",
    version: "0.1.0",
)]
impl Plugin for MidnightcordToneIndicators {
    async fn init() -> Result<(), String> {
        define(&[
            Spec {
                key: PREFIX.to_owned(), title: "Préfixe des indicateurs de ton".to_owned(),
                description: None, kind: Kind::Text("/".to_owned()),
            },
            Spec {
                key: CUSTOM.to_owned(), title: "Indicateurs de ton personnalisés".to_owned(),
                description: Some("Sépare les définitions par des points-virgules. Exemple : jk=Pour rire".to_owned()),
                kind: Kind::Multiline(String::new()),
            },
        ]);
        configure()?;
        let decoration = decorate(DRAW, Decoration::MessageContent.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        let updates = subscribe(UPDATE, Event::MessageUpdate.name(), Filter {
            channel: None, guild: None, author: None,
        })?;
        CACHE.with_borrow_mut(|cache| cache.decoration = Some(decoration));
        UPDATES.set(Some(updates));
        Ok(())
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if tag != DRAW || id < MIN_ID { return None; }
        let scope = Scope::foreground()?;
        let (markers, ticket) = CACHE.with_borrow_mut(|cache| cache.lookup(scope, id));
        if let Some(ticket) = ticket { defer(READ, ticket); }
        let markers = markers?;
        let label = RULES.with_borrow(|rules| rules.as_ref()?.describe(markers))?;
        Some(Rendered { pieces: vec![Piece { text: label, color: None, icons: Vec::new() }], tint: None })
    }

    async fn setting_changed(key: String, _value: Value) {
        if matches!(key.as_str(), PREFIX | CUSTOM) && configure().is_ok() {
            CACHE.with_borrow_mut(|cache| cache.refresh(true));
        }
    }

    async fn account_switched(_user: u64) {
        CACHE.with_borrow_mut(|cache| cache.refresh(true));
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if tag != UPDATE || payload.channel().is_none_or(|channel| current_place().channel != Some(channel)) {
            return;
        }
        let fields = payload.json();
        if ["content", "flags", "hidden", "redacted", "unavailable"].into_iter().any(|key| fields.get(key).is_some()) {
            CACHE.with_borrow_mut(|cache| cache.refresh(true));
        }
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag == READ { fill(&CACHE, tag, ticket, SQL, decode).await; }
    }
}
