/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use sunbird::plugin::{tweaks::{Held, take}, ui::toast};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "idleTimeout",
        title = "Délai avant le statut inactif",
        description = "Choisis de 10 à 60 minutes, ou 0 pour ne jamais passer automatiquement en inactif. La valeur 10 rétablit le délai habituel. Le retour en ligne reste automatique.",
        default = 10.0
    )]
    minutes: f64,
}

thread_local! {
    static HELD: RefCell<Option<(u16, Held)>> = const { RefCell::new(None) };
}

fn update(minutes: f64) -> Result<(), &'static str> {
    HELD.with_borrow_mut(|held| timeout::apply(held, minutes, |key| {
        take(key).map_err(|_| "Ce client Windows ne prend pas en charge le délai d’inactivité personnalisé.")
    }))
}

struct MidnightcordCustomIdle;

#[sunbird_sdk::plugin(
    platform: "windows",
    enabled: false,
    grants: [],
    settings: Options,
    description: "Prolonge ou désactive le délai de passage automatique au statut inactif sur ce client Windows.",
    author: "Midnightcord, port de CustomIdle par newwares",
    version: "0.1.0",
)]
impl Plugin for MidnightcordCustomIdle {
    async fn init() -> Result<(), String> {
        update(Options::load().minutes).map_err(str::to_owned)
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(reason) = update(options.minutes) {
            toast(&format!("Délai inchangé. {reason}"));
        }
    }
}
