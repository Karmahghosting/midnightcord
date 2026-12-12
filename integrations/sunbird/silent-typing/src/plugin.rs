/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use crate::policy::Policy;
use exports::sunbird::plugin::discord_write_handler::RequestVerdict;
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Route},
    discord_write::intercept_requests,
    entities::Body,
};
use sunbird_sdk::Api;

const TYPING: u32 = 1;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "enabledGlobally", title = "Activer la saisie silencieuse", default = true)]
    enabled_globally: bool,
    #[setting(key = "defaultHidden", title = "Masquer ma saisie par défaut", default = true)]
    default_hidden: bool,
    #[setting(
        key = "enabledLocations",
        title = "Salons où masquer ma saisie",
        description = "Identifiants de salons ou de DM séparés par des virgules. Utilisés quand la saisie reste visible par défaut.",
        default = ""
    )]
    enabled_locations: String,
    #[setting(
        key = "disabledLocations",
        title = "Salons où afficher ma saisie",
        description = "Identifiants de salons ou de DM séparés par des virgules. Utilisés quand la saisie est masquée par défaut.",
        default = ""
    )]
    disabled_locations: String,
}

#[derive(Default)]
struct State {
    policy: Policy,
    typing: Option<Interceptor>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

fn apply_settings(options: Options) {
    STATE.with_borrow_mut(|state| {
        state.policy = Policy::new(
            options.enabled_globally,
            options.default_hidden,
            &options.enabled_locations,
            &options.disabled_locations,
        );
        if !state.policy.enabled() {
            state.typing = None;
        } else if state.typing.is_none() {
            state.typing = Some(intercept_requests(
                TYPING,
                &Route {
                    method: Some(Method::Post),
                    endpoint: Api::Typing.into(),
                },
            ));
        }
    });
}

struct MidnightcordSilentTyping;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [discord_write],
    description: "Masque tes indicateurs de saisie dans les salons choisis.",
    version: "0.1.0",
    author: "Midnightcord, port de SilentTyping par Ven, Rini, ImBanana et Etorix",
    settings: Options,
    enabled: false,
)]
impl Plugin for MidnightcordSilentTyping {
    async fn init() -> Result<(), String> {
        apply_settings(Options::load());
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        apply_settings(options);
    }

    fn discord_request(tag: u32, request: Request, _body: &Body) -> RequestVerdict {
        if tag == TYPING && STATE.with_borrow(|state| {
            state.policy.suppresses(
                matches!(request.method, Method::Post),
                request.endpoint.as_deref() == Some(Api::Typing.name()),
                &request.path,
                request.channel,
            )
        }) {
            RequestVerdict::Drop
        } else {
            RequestVerdict::Keep
        }
    }
}
