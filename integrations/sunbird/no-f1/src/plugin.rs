/*
 * Midnightcord port of NoF1 for the Sunbird Rust SDK.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::shortcut;
use std::cell::RefCell;
use sunbird::plugin::tweaks::{Held, take};
use sunbird_sdk::Tweak;

thread_local! {
    // Dropping the SDK resource restores Discord's own F1 behavior.
    static SUPPRESSED: RefCell<Option<Held>> = const { RefCell::new(None) };
}

struct MidnightcordNoF1;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Désactive le raccourci F1 qui ouvre la page d’aide de Discord.",
    version: "0.1.0",
    author: "Midnightcord, port de NoF1 par Cyn",
)]
impl Plugin for MidnightcordNoF1 {
    async fn init() -> Result<(), String> {
        SUPPRESSED
            .with_borrow_mut(|held| shortcut::take_once(held, || take(Tweak::NoF1.name())))
            .map_err(|error| {
                format!("Le raccourci F1 n’est pas configurable sur ce client : {}", error.name())
            })
    }
}
