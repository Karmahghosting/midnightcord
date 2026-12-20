/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use exports::sunbird::plugin::rewrite_handler::Verdict;
use rules::Rules;
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription},
    host::{current_user, foreground_user},
    json::{Kind, Value},
    rewrite::intercept,
    ui::toast,
};
use sunbird_sdk::Event;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "mutedUserIds", title = "Utilisateurs dont les mentions restent silencieuses",
        description = "Identifiants séparés par des virgules ou des retours à la ligne. Liste locale commune aux comptes, uniquement en serveur.",
        multiline, default = ""
    )]
    users: String,
}

struct Active {
    rules: Rules,
    _subscriptions: [Subscription; 2],
}

thread_local! {
    static ACTIVE: RefCell<Option<Active>> = const { RefCell::new(None) };
}

fn configure(options: Options) -> Result<(), String> {
    let rules = Rules::parse(&options.users)?;
    ACTIVE.with_borrow_mut(|current| {
        if rules.empty() {
            *current = None;
        } else if let Some(active) = current {
            active.rules = rules;
        } else {
            let all = Filter { channel: None, guild: None, author: None };
            *current = Some(Active {
                rules,
                _subscriptions: [
                    intercept(1, Event::MessageCreate.name(), all).map_err(|e| e.name().to_owned())?,
                    intercept(2, Event::MessageUpdate.name(), all).map_err(|e| e.name().to_owned())?,
                ],
            });
        }
        Ok(())
    })
}

impl rules::Row for Value {
    fn has(&self, key: &str) -> bool { self.get(key).is_some() }
    fn replace(&self, key: &str, json: &str) { self.set(key, json); }
}

struct MidnightcordSilenceUsers;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [rewrite],
    settings: Options,
    description: "Neutralise les mentions reçues des utilisateurs choisis sur les serveurs, en conservant les messages.",
    author: "Midnightcord, port de SilenceUsers par dka",
    version: "0.1.0",
)]
impl Plugin for MidnightcordSilenceUsers {
    async fn init() -> Result<(), String> {
        configure(Options::load())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(error) = configure(options) {
            toast(&format!("Filtre inchangé. {error}"));
        }
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if !matches!(tag, 1 | 2) || payload.guild().is_none() {
            return Verdict::Keep;
        }
        let Some(message) = payload.message() else { return Verdict::Keep };
        let author = message.author().and_then(|user| user.id());
        let eligible = ACTIVE.with_borrow(|slot| {
            slot.as_ref().is_some_and(|active| {
                active.rules.applies(current_user(), foreground_user(), author, payload.guild())
            })
        });
        if eligible {
            let json = message.json();
            if json.get("webhook_id").is_none_or(|id| id.kind() == Kind::Null) {
                rules::silence(&json);
            }
        }
        Verdict::Keep
    }
}
