/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use exports::sunbird::plugin::rewrite_handler::Verdict;
use rules::{Key, Recent, Rules};
use sunbird::plugin::{
    entities::MessageFlags,
    gateway::{Filter, Payload, Subscription},
    host::{current_user, foreground_user, now},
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
    recent: Recent,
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
            active.recent = Recent::default();
        } else {
            let all = Filter { channel: None, guild: None, author: None };
            *current = Some(Active {
                rules,
                recent: Recent::default(),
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

    async fn account_switched(_user: u64) {
        ACTIVE.with_borrow_mut(|slot| {
            if let Some(active) = slot { active.recent = Recent::default(); }
        });
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if !matches!(tag, 1 | 2) { return Verdict::Keep; }
        let Some(account) = foreground_user().filter(|id| current_user() == Some(*id)) else { return Verdict::Keep };
        let Some(message) = payload.message() else { return Verdict::Keep };
        let Some(guild) = payload.guild() else { return Verdict::Keep };
        let json = message.json();
        let author = message.author().and_then(|user| user.id());
        let webhook = json.get("webhook_id").is_some_and(|id| id.kind() != Kind::Null);
        let eligible = ACTIVE.with_borrow_mut(|slot| {
            let Some(active) = slot else { return false };
            let confirmed = if tag == 2 && !webhook && author.is_none() && json.get("author").is_none() {
                None
            } else {
                Some(!webhook && active.rules.applies(Some(account), Some(account), author, Some(guild)))
            };
            let (Some(channel), Some(message)) = (message.channel(), message.id()) else {
                return confirmed == Some(true);
            };
            active.recent.applies(Key { account, guild, channel, message }, now(), confirmed)
        });
        if eligible {
            rules::silence(&json);
            if json.get("flags").is_some_and(|v| v.kind() == Kind::Number && v.unsigned().is_some()) {
                let _ = message.set_flags(message.flags() | MessageFlags::SUPPRESS_NOTIFICATIONS);
            }
        }
        Verdict::Keep
    }
}
