/*
 * Midnightcord port of NotificationVolume for the Sunbird Rust SDK.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod volume;

use std::cell::RefCell;
use sunbird::plugin::{
    log::{Level, write},
    tweaks::{Held, take},
};
use volume::SoundVolume;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "notificationVolume",
        title = "Volume des notifications",
        description = "Règle les sons de Discord de 0 à 100 %, y compris les sonneries",
        default = 100.0
    )]
    notification_volume: f64,
}

thread_local! {
    static VOLUME: RefCell<SoundVolume<Held>> = const { RefCell::new(SoundVolume::new()) };
}

fn update(raw_volume: f64) {
    let result = VOLUME.with_borrow_mut(|volume| {
        volume.apply(raw_volume, |percent| take(&sunbird_sdk::sound_volume(percent)))
    });
    if let Err(error) = result {
        write(
            Level::Warn,
            &format!("Volume des notifications indisponible sur ce client : {}", error.name()),
        );
    }
}

struct MidnightcordNotificationVolume;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Règle le volume des notifications et des autres sons de Discord.",
    version: "0.1.0",
    author: "Midnightcord, port de NotificationVolume par philipbry",
    settings: Options,
)]
impl Plugin for MidnightcordNotificationVolume {
    async fn init() -> Result<(), String> {
        update(Options::load().notification_volume);
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        update(options.notification_volume);
    }
}
