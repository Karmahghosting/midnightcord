/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use exports::sunbird::plugin::{gateway_send_handler::Verdict, ui_handler::Event};
use filter::{FILTER_TAG, configure, replacement};
use sunbird::plugin::{
    gateway_send::{SendHook, intercept},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    storage,
    types::{Icon, Place},
    ui::{Button, ButtonStyle, Component, Mounted, Node, mount, toast},
};
use sunbird_sdk::{SendOp, Slot};

const SHOW_BUTTON: &str = "showAccountButton";
const TOGGLE: &str = "toggleSpotifyActivity";
const SAVED: &str = "filterSpotifyListening";

struct AccountButton {
    tag: u32,
    node: Node,
    _mounted: Mounted,
}

thread_local! {
    static HOOK: RefCell<Option<SendHook>> = const { RefCell::new(None) };
    static BUTTON: RefCell<Option<AccountButton>> = const { RefCell::new(None) };
    static LAST_TAG: Cell<u32> = const { Cell::new(FILTER_TAG) };
}

fn filtering() -> bool {
    HOOK.with_borrow(Option::is_some)
}

fn set_filter(hide: bool) -> Result<(), String> {
    HOOK.with_borrow_mut(|hook| {
        configure(hook, hide, || intercept(FILTER_TAG, SendOp::PresenceUpdate.op()).ok())
            .map_err(str::to_owned)
    })
}

fn label(hide: bool) -> &'static str {
    if hide { "Arrêter de filtrer l’écoute Spotify" } else { "Filtrer l’écoute Spotify" }
}

fn icon(hide: bool) -> Icon {
    let slash = if hide { r#"<path d="M3 3l18 18"/>"# } else { "" };
    Icon::Svg(format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><path d="M6 9q6-2 12 1M7 12q5-1.6 10 .8M8 15q4-1.2 8 .6"/>{slash}</svg>"#
    ))
}

fn button(hide: bool) -> Component {
    Component::Button(Button {
        label: label(hide).to_owned(),
        icon: Some(icon(hide)),
        style: if hide { ButtonStyle::Danger } else { ButtonStyle::Icon },
        active: false,
        disabled: false,
    })
}

fn refresh_settings() {
    // The SDK exposes settings.get but no setter. A button can share the
    // account control's actual state instead of leaving a stale switch.
    let hide = filtering();
    define(&[
        Spec {
            key: TOGGLE.to_owned(),
            title: label(hide).to_owned(),
            description: Some("Agit sur les prochaines mises à jour de présence de tous les comptes de cet appareil. Les réglages Discord restent inchangés.".to_owned()),
            kind: Kind::Button(Some(icon(hide))),
        },
        Spec {
            key: SHOW_BUTTON.to_owned(),
            title: "Afficher le bouton Spotify à côté du micro".to_owned(),
            description: None,
            kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
        },
    ]);
}

fn show_button(show: bool) {
    if !show {
        BUTTON.set(None);
        return;
    }
    let component = button(filtering());
    if BUTTON.with_borrow(|slot| slot.as_ref().is_some_and(|b| b.node.update(&component).is_ok())) {
        return;
    }
    BUTTON.set(None);
    let Some(tag) = LAST_TAG.get().checked_add(1) else { return };
    LAST_TAG.set(tag);
    let mounted = Node::create(tag, &component).and_then(|node| {
        mount(Slot::AccountActions.name(), &node).map(|handle| AccountButton { tag, node, _mounted: handle })
    });
    match mounted {
        Ok(control) => BUTTON.set(Some(control)),
        Err(_) => toast("Bouton Spotify indisponible ici. Le filtre reste accessible dans les réglages."),
    }
}

fn toggle() {
    let hide = !filtering();
    if let Err(error) = set_filter(hide) {
        return toast(&error);
    }
    let saved = storage::set(SAVED, if hide { "true" } else { "false" }).is_ok();
    refresh_settings();
    if BUTTON.with_borrow(Option::is_some) {
        show_button(true);
    }
    let message = if hide {
        "Filtre Spotify activé pour les prochaines mises à jour de présence."
    } else {
        "Filtre Spotify désactivé pour les prochaines mises à jour de présence."
    };
    if saved { toast(message); }
    else { toast(&format!("{message} Sauvegarde locale incertaine.")); }
}

struct MidnightcordSpotifyActivityToggle;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [gateway_send],
    description: "Filtre l’écoute Spotify dans les prochaines mises à jour de présence émises par ce client.",
    author: "Midnightcord, port de SpotifyActivityToggle par thororen",
    version: "0.1.0",
)]
impl Plugin for MidnightcordSpotifyActivityToggle {
    async fn init() -> Result<(), String> {
        set_filter(storage::get(SAVED).as_deref() == Some("true"))?;
        refresh_settings();
        show_button(matches!(get(SHOW_BUTTON), Value::Switch(true)));
        Ok(())
    }

    async fn setting_pressed(key: String) {
        if key == TOGGLE { toggle(); }
    }

    async fn setting_changed(key: String, value: Value) {
        if key == SHOW_BUTTON && let Value::Switch(show) = value {
            show_button(show);
        }
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        if matches!(event, Event::Press)
            && BUTTON.with_borrow(|slot| slot.as_ref().is_some_and(|button| button.tag == tag))
        {
            toggle();
        }
    }

    fn gateway_send(tag: u32, op: u32, data: String) -> Verdict {
        replacement(filtering(), tag, op, &data).map_or(Verdict::Keep, Verdict::Replace)
    }
}
