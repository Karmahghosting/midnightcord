/*
 * Midnightcord port of MessageClickActions' edit and reply gestures.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::cell::RefCell;
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    host::current_user,
    log::{Level, write},
    ui::{Gesture, Mounted, TapModifier, add_double_tap_with_modifier, current_place},
};

// The SDK's derived choice methods have to be in the same module as Options.
include!("decision.rs");

const MESSAGE_GESTURE: u32 = 0;

#[derive(Clone, Copy, PartialEq, Eq, sunbird_sdk::Choice)]
enum Modifier {
    #[choice(value = "NONE", label = "Aucun")]
    None,
    #[choice(value = "CTRL", label = "Ctrl / Cmd")]
    Ctrl,
    #[choice(value = "SHIFT", label = "Maj")]
    Shift,
}

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "doubleClickAction",
        title = "Double-clic sur tes messages",
        default = OwnAction::Edit
    )]
    own: OwnAction,
    #[setting(
        key = "doubleClickOthersAction",
        title = "Double-clic sur les messages des autres",
        default = OtherAction::Reply
    )]
    others: OtherAction,
    #[setting(
        key = "doubleClickModifier",
        title = "Touche à maintenir",
        default = Modifier::None
    )]
    modifier: Modifier,
}

thread_local! {
    static DOUBLE_CLICK: RefCell<Option<(Modifier, Mounted)>> = const { RefCell::new(None) };
}

fn register_gesture(modifier: Modifier) -> Result<(), String> {
    DOUBLE_CLICK.with_borrow_mut(|current| {
        if current.as_ref().is_some_and(|(active, _)| *active == modifier) {
            return Ok(());
        }
        let required = match modifier {
            Modifier::None => None,
            Modifier::Ctrl => Some(TapModifier::Ctrl),
            Modifier::Shift => Some(TapModifier::Shift),
        };
        let handle = add_double_tap_with_modifier(MESSAGE_GESTURE, required)
            .map_err(|error| error.name().to_owned())?;
        *current = Some((modifier, handle));
        Ok(())
    })
}

struct MidnightcordMessageClickActions;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Ouvre une réponse ou le mode édition par double-clic sur un message.",
    version: "0.1.0",
    author: "Midnightcord, port de MessageClickActions",
    settings: Options,
    enabled: false,
)]
impl Plugin for MidnightcordMessageClickActions {
    async fn init() -> Result<(), String> {
        register_gesture(Options::load().modifier)
    }

    async fn setting_changed(key: OptionsKey, options: Options) {
        if matches!(key, OptionsKey::Modifier)
            && let Err(error) = register_gesture(options.modifier)
        {
            write(Level::Warn, &format!("Impossible de changer le raccourci de double-clic : {error}"));
        }
    }

    fn double_tapped(tag: u32, message: &Message) -> Option<Gesture> {
        if tag != MESSAGE_GESTURE || !message.id().is_some_and(|id| id != 0) {
            return None;
        }
        let active = current_place().channel.filter(|id| *id != 0)?;
        if message.channel() != Some(active)
            || message.flags().intersects(MessageFlags::EPHEMERAL | MessageFlags::LOADING)
        {
            return None;
        }
        let options = Options::load();
        let author = message.author().and_then(|author| author.id());
        match select_draft(current_user(), author, options.own, options.others)? {
            DraftAction::Edit => Some(Gesture::Edit),
            DraftAction::Reply => Some(Gesture::Reply),
        }
    }
}
