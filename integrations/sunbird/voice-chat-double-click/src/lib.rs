/*
 * Midnightcord port of VoiceChatDoubleClick for the Sunbird Rust SDK.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod join_request;

use std::cell::RefCell;

use exports::sunbird::plugin::voice_join_handler::Verdict;
use sunbird::plugin::{host, ui};

use join_request::JoinRequests;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "enabled",
        title = "Double-clic pour rejoindre un vocal",
        description = "Demande deux sélections rapprochées du même salon vocal",
        default = false
    )]
    enabled: bool,
}

thread_local! {
    static MOUNTED: RefCell<Option<ui::Mounted>> = const { RefCell::new(None) };
    static REQUESTS: RefCell<JoinRequests> = RefCell::new(JoinRequests::default());
}

fn set_enabled(enabled: bool) -> Result<(), String> {
    REQUESTS.with_borrow_mut(JoinRequests::reset);
    MOUNTED.with_borrow_mut(|mounted| {
        if enabled && mounted.is_none() {
            *mounted = Some(ui::hook_voice_join_requests(0).map_err(|error| {
                format!("Le contrôle des demandes vocales est indisponible : {}", error.name())
            })?);
        } else if !enabled {
            mounted.take();
        }
        Ok(())
    })
}

struct MidnightcordVoiceChatDoubleClick;

#[sunbird_sdk::plugin(
    platform: "desktop",
    settings: Options,
    grants: [],
    description: "Demande une deuxième sélection avant de rejoindre le même salon vocal.",
    version: "0.1.0",
    author: "Midnightcord, port de VoiceChatDoubleClick",
    unlisted: true,
)]
impl Plugin for MidnightcordVoiceChatDoubleClick {
    async fn init() -> Result<(), String> {
        set_enabled(Options::load().enabled)
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(error) = set_enabled(options.enabled) {
            ui::toast(&error);
        }
    }

    async fn account_switched(_user: u64) {
        REQUESTS.with_borrow_mut(JoinRequests::reset);
    }

    fn voice_join_requested(_tag: u32, channel: u64) -> Verdict {
        if MOUNTED.with_borrow(Option::is_none) {
            return Verdict::Keep;
        }
        if REQUESTS.with_borrow_mut(|requests| requests.allows(host::current_user(), channel, host::now())) {
            Verdict::Keep
        } else {
            Verdict::Drop
        }
    }
}
