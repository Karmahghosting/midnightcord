/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, foreground_user},
    json::Kind,
    stores::{self, sql},
    tweaks::{Held, take},
    ui::toast,
};
use sunbird_sdk::{Event, Tweak};

const READY: u32 = 1;
const USER_UPDATE: u32 = 2;

// Keep the rest of the profile in Discord's cache. An absent, partial or
// malformed entry is never proof of a subscription.
const PREMIUM: &str = "
    WITH profile AS (
        SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
            THEN CAST(v AS TEXT) END AS doc FROM meta WHERE k = 'me'
    )
    SELECT JSON_EXTRACT(doc, '$.premium_type') FROM profile
    WHERE JSON_EXTRACT(doc, '$.id') = ?1 AND JSON_TYPE(doc, '$.premium_type') = 'integer'
    LIMIT 2";

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "superReactByDefault",
        title = "Utiliser les super-réactions par défaut",
        description = "Avec Nitro, Discord demande une super-réaction à chaque ajout, y compris par raccourci.",
        default = true
    )]
    super_react_by_default: bool,
}

thread_local! {
    static REACTIONS: RefCell<gate::Gate<Held>> = const { RefCell::new(gate::Gate::new()) };
    static EXPECTED: Cell<Option<u64>> = const { Cell::new(None) };
    static EVENTS: RefCell<Vec<Subscription>> = const { RefCell::new(Vec::new()) };
}

fn foreground() -> Option<u64> {
    let account = foreground_user()?;
    (account != 0 && current_user() == Some(account)
        && EXPECTED.get().is_none_or(|expected| expected == account)).then_some(account)
}

fn acquire() -> Result<Held, ()> {
    // Use Discord's normal reaction path. Never intercept, resend or simulate a reaction.
    take(Tweak::SuperReactions.name()).map_err(|_| {
        toast("Les super-réactions par défaut sont indisponibles sur cette version de Discord.");
    })
}

async fn cached_premium(account: u64) -> Option<i64> {
    let rows = sql(PREMIUM.to_owned(), vec![account.to_string()]).await.ok()?;
    let [row] = rows.rows.as_slice() else { return None };
    let [stores::Cell::Integer(value)] = row.as_slice() else { return None };
    Some(*value)
}

async fn refresh(enabled: bool) {
    let ticket = REACTIONS.with_borrow_mut(|gate| gate.reset(enabled, foreground()));
    let Some(ticket) = ticket else { return };
    let premium = cached_premium(ticket.account).await;
    let selected = foreground();
    REACTIONS.with_borrow_mut(|gate| {
        let _ = gate.complete(ticket, selected, premium, acquire);
    });
}

struct MidnightcordAlwaysSuper;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    settings: Options,
    description: "Active les super-réactions par défaut pour le compte Nitro au premier plan.",
    author: "Midnightcord, SuperReactionTweaks par ant0n et FieryFlames, Always Super par Vimjoyer",
    version: "0.1.0",
)]
impl Plugin for MidnightcordAlwaysSuper {
    async fn init() -> Result<(), String> {
        let filter = Filter { channel: None, guild: None, author: None };
        let mut events = Vec::new();
        for (tag, event) in [(READY, Event::Ready), (USER_UPDATE, Event::UserUpdate)] {
            events.push(subscribe(tag, event.name(), filter).map_err(|error| error.name().to_owned())?);
        }
        EVENTS.set(events);
        refresh(Options::load().super_react_by_default).await;
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        refresh(options.super_react_by_default).await;
    }

    async fn account_switched(account: u64) {
        EXPECTED.set(Some(account));
        refresh(Options::load().super_react_by_default).await;
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if !Options::load().super_react_by_default { return; }
        let json = payload.json();
        let user = match tag {
            READY => json.get("user"),
            USER_UPDATE => Some(json),
            _ => return,
        };
        let Some(user) = user else { return };
        let Some(id) = user.get("id").and_then(|value| value.unsigned()) else { return };
        let tier = user.get("premium_type").filter(|value| value.kind() == Kind::Number)
            .and_then(|value| value.integer());
        let selected = foreground();
        REACTIONS.with_borrow_mut(|gate| {
            let _ = gate.observe(selected, id, tier, acquire);
        });
    }
}
