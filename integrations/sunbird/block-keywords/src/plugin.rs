/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::rewrite_handler::Verdict;
use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use rules::{Display, Rules};
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::Body,
    gateway::{Filter, Payload, Subscription},
    host::{current_user, foreground_user},
    json::{Kind, Value},
    rewrite::intercept,
    settings::{Kind as SettingKind, Spec, SwitchSpec, Value as SettingValue, define, get},
    types::Place,
    ui::toast,
};
use sunbird_sdk::{Api, Event};

const WORDS: &str = "blockedWords";
const REGEX: &str = "useRegex";
const SENSITIVE: &str = "caseSensitive";
const IGNORE: &str = "ignoreBlockedMessages";
const TEST: &str = "regexHelper";

struct Options {
    words: String,
    regex: bool,
    sensitive: bool,
    ignore_new: bool,
}

impl Options {
    fn define() {
        let switch = |default| SettingKind::Switch(SwitchSpec { default, holds: None });
        define(&[
            Spec {
                key: WORDS.to_owned(), title: "Mots à masquer".to_owned(),
                description: Some("Un mot ou motif par ligne ou séparé par des virgules. Liste locale à cette installation.".to_owned()),
                kind: SettingKind::Multiline(String::new()),
            },
            Spec {
                key: REGEX.to_owned(), title: "Utiliser des expressions régulières Rust".to_owned(),
                description: None, kind: switch(false),
            },
            Spec {
                key: SENSITIVE.to_owned(), title: "Respecter les majuscules".to_owned(),
                description: None, kind: switch(false),
            },
            Spec {
                key: TEST.to_owned(), title: tester::TITLE.to_owned(),
                description: Some("Vérifie chaque motif sur un exemple sans l’envoyer ni l’enregistrer.".to_owned()),
                kind: SettingKind::Button(None),
            },
            Spec {
                key: IGNORE.to_owned(), title: "Ignorer les nouveaux messages filtrés".to_owned(),
                description: Some("Sinon, afficher un repère comme dans l’historique.".to_owned()), kind: switch(true),
            },
        ]);
    }

    fn load() -> Self {
        Self {
            words: match get(WORDS) {
                SettingValue::Text(words) => words,
                _ => String::new(),
            },
            regex: matches!(get(REGEX), SettingValue::Switch(true)),
            sensitive: matches!(get(SENSITIVE), SettingValue::Switch(true)),
            ignore_new: !matches!(get(IGNORE), SettingValue::Switch(false)),
        }
    }
}

const CREATE: u32 = 1;
const UPDATE: u32 = 2;
const HISTORY: u32 = 3;

struct Active {
    rules: Rules,
    _hooks: [Subscription; 2],
    _history: Interceptor,
}

thread_local! {
    static ACTIVE: RefCell<Option<Active>> = const { RefCell::new(None) };
}

fn configure(options: Options) -> Result<(), String> {
    let rules = match Rules::compile(&options.words, options.regex, options.sensitive, options.ignore_new) {
        Ok(Some(rules)) => rules,
        Ok(None) => {
            ACTIVE.set(None);
            return Ok(());
        }
        Err(error) => {
            // A bad saved list must not prevent opening the tester after a restart.
            let status = if ACTIVE.with_borrow(Option::is_some) { "Filtre inchangé" } else { "Filtre inactif" };
            toast(&format!("{status}. {error}"));
            return Ok(());
        }
    };
    ACTIVE.with_borrow_mut(|current| {
        if let Some(active) = current {
            active.rules = rules;
        } else {
            let all = Filter { channel: None, guild: None, author: None };
            *current = Some(Active {
                rules,
                _hooks: [
                    intercept(CREATE, Event::MessageCreate.name(), all).map_err(|e| e.name().to_owned())?,
                    intercept(UPDATE, Event::MessageUpdate.name(), all).map_err(|e| e.name().to_owned())?,
                ],
                _history: intercept_responses(HISTORY, &Route { method: Some(Method::Get), endpoint: Api::Messages.into() }),
            });
        }
        Ok(())
    })
}

fn account() -> Option<u64> {
    let id = foreground_user()?;
    (id != 0 && current_user() == Some(id)).then_some(id)
}

fn filter(message: &Value, rules: &Rules, owner: u64, created: bool) -> Verdict {
    let author = message.get("author").and_then(|user| user.get("id")).and_then(|v| v.unsigned());
    let mut fields = Vec::new();
    if let Some(text) = message.get("content").and_then(|value| value.text()) {
        fields.push(text);
    }
    if let Some(embeds) = message.get("embeds") {
        for embed in embeds.items().into_iter().take(10) {
            for key in ["title", "description"] {
                if let Some(text) = embed.get(key).and_then(|value| value.text()) {
                    fields.push(text);
                }
            }
        }
    }
    match rules.display(owner, author, created, fields.iter().map(String::as_str)) {
        Display::Keep => Verdict::Keep,
        Display::Ignore => Verdict::Drop,
        Display::Placeholder => {
            // Preserve message IDs and page length so Discord can still paginate.
            if message.set("content", r#""Message masqué par BlockKeywords.""#) {
                for key in ["embeds", "attachments", "components", "sticker_items", "stickers", "message_snapshots"] {
                    if message.get(key).is_some() {
                        message.set(key, "[]");
                    }
                }
            }
            Verdict::Keep
        }
    }
}

struct MidnightcordBlockKeywords;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [rewrite, discord_write],
    description: "Filtre localement les messages et aperçus contenant les mots de ton choix.",
    version: "0.1.0",
    author: "Midnightcord, port de BlockKeywords par catcraft et secp192k1",
)]
impl Plugin for MidnightcordBlockKeywords {
    async fn init() -> Result<(), String> {
        Options::define();
        configure(Options::load())
    }

    async fn setting_changed(key: String, _value: SettingValue) {
        if !matches!(key.as_str(), WORDS | REGEX | SENSITIVE | IGNORE) { return; }
        tester::close();
        if let Err(error) = configure(Options::load()) {
            toast(&format!("Filtre inchangé. {error}"));
        }
    }

    async fn setting_pressed(key: String) {
        if key == TEST { tester::open(Options::load()); }
    }

    async fn account_switched(_user: u64) {
        tester::close();
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        tester::handle(tag, event);
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        let Some(owner) = account() else { return Verdict::Keep };
        ACTIVE.with_borrow(|active| {
            let Some(active) = active else { return Verdict::Keep };
            filter(&payload.json(), &active.rules, owner, tag == CREATE)
        })
    }

    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if tag != HISTORY || request.method != Method::Get || status != 200 { return None; }
        let channel = request.channel?;
        let owner = account()?;
        let list = body.json()?;
        if list.kind() != Kind::Array { return None; }
        ACTIVE.with_borrow(|active| {
            let Some(active) = active else { return };
            for message in list.items().into_iter().take(100) {
                if message.get("channel_id").and_then(|id| id.unsigned()) == Some(channel) {
                    filter(&message, &active.rules, owner, false);
                }
            }
        });
        None
    }
}
