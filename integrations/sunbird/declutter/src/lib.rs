/* Midnightcord port of Vencord Declutter. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;

use sunbird::plugin::tweaks::{Held, hide};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "removeGiftButton", title = "Masquer le bouton Cadeau", default = true)]
    remove_gift_button: bool,
    #[setting(key = "removeShopAboveDms", title = "Masquer Nitro et la Boutique dans les messages privés", default = false)]
    remove_shop_above_dms: bool,
    #[setting(key = "removeQuestsAboveDms", title = "Masquer les Quêtes dans les messages privés", default = false)]
    remove_quests_above_dms: bool,
}

thread_local! {
    static HIDDEN: RefCell<[Option<Held>; 4]> = const { RefCell::new([None, None, None, None]) };
}

fn refresh(options: Options) {
    let rows = [
        ("composer.gift", options.remove_gift_button),
        ("dm.nitro", options.remove_shop_above_dms),
        ("dm.shop", options.remove_shop_above_dms),
        ("dm.quests", options.remove_quests_above_dms),
    ];
    HIDDEN.with_borrow_mut(|hidden| {
        for ((target, remove), held) in rows.into_iter().zip(hidden) {
            if !remove { *held = None; }
            else if held.is_none() { *held = hide(target).ok(); }
        }
    });
}

struct MidnightcordDeclutter;

#[sunbird_sdk::plugin(
    platform: "desktop",
    settings: Options,
    grants: [],
    enabled: false,
    description: "Masque le bouton Cadeau et les entrées Nitro, Boutique et Quêtes selon tes réglages.",
    author: "Midnightcord, port de Declutter",
    version: "0.1.0",
)]
impl Plugin for MidnightcordDeclutter {
    async fn init() -> Result<(), String> {
        refresh(Options::load());
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        refresh(options);
    }
}
