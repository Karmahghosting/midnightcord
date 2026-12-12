/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use crate::draft::{ButtonAuthority, DraftPlace, PREFIX};
use exports::sunbird::plugin::ui_handler::Event;
use sunbird::plugin::{
    host::current_user,
    types::{Icon, Place},
    ui::{Button, ButtonStyle, Component, Mounted, Node, current_place, insert_composer, mount, toast},
};
use sunbird_sdk::Slot;

const BELL_ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 20a2 2 0 0 0 4 0M18 12a6 6 0 0 0-8.6-5.4M6.3 8.5A6 6 0 0 0 6 10c0 3.2-.8 4.5-2 6h12M3 3l18 18"/></svg>"#;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "showComposerButton",
        title = "Bouton du préfixe @silent",
        description = "Place le curseur au début du brouillon avant d’utiliser ce bouton, puis envoie le message toi-même.",
        default = false
    )]
    show_composer_button: bool,
}

struct ComposerButton {
    _mounted: Mounted,
    authority: ButtonAuthority,
}

thread_local! {
    static BUTTON: RefCell<Option<ComposerButton>> = const { RefCell::new(None) };
    static LAST_TAG: Cell<u32> = const { Cell::new(0) };
}

fn draft_place(place: Place) -> DraftPlace {
    DraftPlace {
        channel: place.channel,
        guild: place.guild,
    }
}

fn update_button(options: Options) -> Result<(), String> {
    drop(BUTTON.replace(None));
    let tag = LAST_TAG.with(|previous| {
        let tag = previous.get().checked_add(1)?;
        previous.set(tag);
        Some(tag)
    });
    let Some(tag) = tag.filter(|_| options.show_composer_button) else {
        return Ok(());
    };

    let authority = ButtonAuthority {
        tag,
        account: current_user().filter(|&id| id != 0),
    };
    let node = Node::create(
        tag,
        &Component::Button(Button {
            label: "Insérer @silent au début du brouillon".to_owned(),
            icon: Some(Icon::Svg(BELL_ICON.to_owned())),
            style: ButtonStyle::Icon,
            active: false,
            disabled: false,
        }),
    )
    .map_err(|error| error.name())?;
    let mounted = mount(Slot::ComposerActions.name(), &node).map_err(|error| error.name())?;
    if LAST_TAG.get() == tag {
        BUTTON.set(Some(ComposerButton {
            _mounted: mounted,
            authority,
        }));
    }
    Ok(())
}

fn refresh_button(options: Options) {
    if update_button(options).is_err() {
        toast("Le bouton @silent n’est pas disponible sur ce client.");
    }
}

struct MidnightcordSilentMessagePrefix;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [],
    description: "Insère @silent dans le brouillon depuis le composeur.",
    author: "Midnightcord, port de SilentMessageToggle par Nuckyz, CatNoir et Z1xus",
    version: "0.1.0",
    enabled: false,
    settings: Options,
)]
impl Plugin for MidnightcordSilentMessagePrefix {
    async fn init() -> Result<(), String> {
        update_button(Options::load())
    }

    async fn account_switched(_user: u64) {
        refresh_button(Options::load());
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        refresh_button(options);
    }

    async fn ui_event(tag: u32, event: Event, place: Place) {
        if !matches!(event, Event::Press) || !Options::load().show_composer_button {
            return;
        }
        let Some(authority) = BUTTON.with_borrow(|button| button.as_ref().map(|button| button.authority)) else {
            return;
        };
        let Some(account) = authority.account_for_press(
            tag,
            draft_place(place),
            draft_place(current_place()),
            current_user(),
        ) else {
            return;
        };
        if current_user() != Some(account) {
            return;
        }
        if insert_composer(PREFIX).is_err() {
            toast("Impossible d’insérer le préfixe dans le brouillon.");
        }
    }
}
