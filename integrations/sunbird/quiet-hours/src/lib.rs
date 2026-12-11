/*
 * Midnightcord port of the QuietHours sound schedule to the Sunbird Rust SDK.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod schedule;

use std::cell::RefCell;

use schedule::{QuietSounds, Schedule, local_minute};
use sunbird::plugin::{
    host,
    log::{Level, write},
    tweaks::{Held, take},
};

const POLL: u32 = 1;
const POLL_INTERVAL: u32 = 15_000;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "quietHoursEnabled",
        title = "Couper les sons pendant les heures calmes",
        description = "Coupe les sons et les sonneries de Discord. Les bannières et l’audio des appels restent actifs.",
        default = false
    )]
    enabled: bool,
    #[setting(key = "quietStart", title = "Début en heure locale (HH:MM)", default = "22:00")]
    start: String,
    #[setting(key = "quietEnd", title = "Fin en heure locale (HH:MM)", default = "08:00")]
    end: String,
}

thread_local! {
    static SOUNDS: RefCell<QuietSounds<Held>> = const { RefCell::new(QuietSounds::new()) };
}

fn refresh() {
    let result = SOUNDS.with_borrow_mut(|sounds| {
        let minute = if sounds.enabled() {
            let now = host::now();
            local_minute(now, host::local_offset(now))
        } else {
            None
        };
        sounds.refresh(minute, || take(&sunbird_sdk::sound_volume(0)))
    });
    if let Err(error) = result {
        write(Level::Warn, &format!("Heures calmes, réglage sonore indisponible : {}", error.name()));
    }
}

fn configure(options: Options) {
    let schedule = if options.enabled { Schedule::new(&options.start, &options.end) } else { None };
    let start = SOUNDS.with_borrow_mut(|sounds| sounds.configure(schedule));
    refresh();
    if start {
        host::defer(POLL, 0);
    }
}

struct MidnightcordQuietHoursSounds;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Coupe les sons de Discord aux heures choisies sans toucher au son des appels.",
    version: "0.1.0",
    author: "Midnightcord, port de QuietHours",
    settings: Options,
)]
impl Plugin for MidnightcordQuietHoursSounds {
    async fn init() -> Result<(), String> {
        configure(Options::load());
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        configure(options);
    }

    async fn deferred(tag: u32, _id: u64) {
        if tag != POLL {
            return;
        }
        while SOUNDS.with_borrow_mut(QuietSounds::continue_polling) {
            host::sleep(POLL_INTERVAL).await;
            refresh();
        }
    }
}
