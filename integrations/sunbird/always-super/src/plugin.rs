/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    discord_write::set_account_switch,
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, foreground_user},
    json::Kind,
    settings::{Kind as SettingKind, Spec, SwitchSpec, Value, define, get},
    stores::{self, sql},
    tweaks::{Held, take},
    ui::{Choice, choose, toast},
};
use sunbird_sdk::{AccountSwitch, Event, Tweak};

const READY: u32 = 1;
const USER_UPDATE: u32 = 2;

// Keep the rest of the profile in Discord's cache. An absent, partial or
// malformed entry is never proof of a subscription.
const PREMIUM: &str = include_str!("premium.sql");
const DEFAULT_SUPER: &str = "superReactByDefault";
const ANIMATIONS: &str = "manageEmojiAnimations";

fn enabled() -> bool {
    !matches!(get(DEFAULT_SUPER), Value::Switch(false))
}

thread_local! {
    static CONSENT: RefCell<animation::Consent> = RefCell::default();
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

async fn choose_animations() {
    let Some(owner) = foreground() else {
        toast("Impossible de vérifier le compte Discord actif.");
        return;
    };
    let Some(ticket) = CONSENT.with_borrow_mut(|state| state.start(owner)) else { return };
    let choice = choose(
        Some("Animations des émojis et super-réactions".to_owned()),
        Some("Ce réglage d’accessibilité Discord modifie les animations de tous les émojis et des super-réactions de ce compte. Il reste actif après la fermeture du plugin. Le nombre d’animations simultanées reste géré par Discord.".to_owned()),
        ["Annuler", "Désactiver les animations", "Activer les animations"].into_iter()
            .map(|label| Choice { label: label.to_owned(), icon: None, danger: false }).collect(),
    ).await;
    let account = foreground();
    let confirmed = CONSENT.with_borrow_mut(|state| state.confirm(ticket, account, choice));
    let result = if let Some(on) = confirmed {
        Some((on, set_account_switch(AccountSwitch::AnimateEmoji.name().to_owned(), on).await))
    } else {
        None
    };
    if !CONSENT.with_borrow_mut(|state| state.finish(ticket)) || foreground() != Some(owner) {
        return;
    }
    match result {
        Some((true, Ok(()))) => toast("Animations des émojis et super-réactions activées."),
        Some((false, Ok(()))) => toast("Animations des émojis et super-réactions désactivées."),
        Some((_, Err(_))) => toast("Discord n’a pas confirmé le changement. Vérifie les émojis animés dans Paramètres > Accessibilité."),
        None => (),
    }
}

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway, discord_write],
    enabled: false,
    description: "Super-réactions par défaut avec Nitro et contrôle des animations Discord.",
    author: "Midnightcord, SuperReactionTweaks par ant0n et FieryFlames, Always Super par Vimjoyer",
    version: "0.1.0",
)]
impl Plugin for MidnightcordAlwaysSuper {
    async fn init() -> Result<(), String> {
        CONSENT.with_borrow_mut(animation::Consent::invalidate);
        define(&[
            Spec {
                key: DEFAULT_SUPER.to_owned(),
                title: "Utiliser les super-réactions par défaut".to_owned(),
                description: Some("Avec Nitro, Discord demande une super-réaction à chaque ajout, y compris par raccourci.".to_owned()),
                kind: SettingKind::Switch(SwitchSpec { default: true, holds: None }),
            },
            Spec {
                key: ANIMATIONS.to_owned(),
                title: "Gérer les animations des émojis et super-réactions".to_owned(),
                description: Some("Modifier le réglage commun d’accessibilité du compte Discord actif.".to_owned()),
                kind: SettingKind::Button(None),
            },
        ]);
        let filter = Filter { channel: None, guild: None, author: None };
        let mut events = Vec::new();
        for (tag, event) in [(READY, Event::Ready), (USER_UPDATE, Event::UserUpdate)] {
            events.push(subscribe(tag, event.name(), filter).map_err(|error| error.name().to_owned())?);
        }
        EVENTS.set(events);
        refresh(enabled()).await;
        Ok(())
    }

    async fn setting_pressed(key: String) {
        if key == ANIMATIONS { choose_animations().await; }
    }

    async fn setting_changed(key: String, _value: Value) {
        if key == DEFAULT_SUPER { refresh(enabled()).await; }
    }

    async fn account_switched(account: u64) {
        CONSENT.with_borrow_mut(animation::Consent::invalidate);
        EXPECTED.set(Some(account));
        refresh(enabled()).await;
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if !enabled() { return; }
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
