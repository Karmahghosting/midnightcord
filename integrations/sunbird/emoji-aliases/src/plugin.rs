/*
 * Midnightcord port of the alias feature of FavEmojiFirst.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::aliases::{Aliases, account_key};
use super::settings_ui;
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    commands::{
        Branch, Command, CommandOption, CommandShape, Invocation, OptionKind, OptionValue, Outcome,
        Subcommand, declare_command,
    },
    host, storage,
    types::Place,
    ui::{Completion, Completions, add_completions, current_place},
};

const MANAGEMENT: u32 = 0;
pub(super) const ACCOUNT_UNKNOWN: &str = "Le compte Discord actif n’a pas pu être identifié.";
const NO_COMPLETIONS: &str = "L’autocomplétion n’est pas disponible sur ce client.";

thread_local! {
    static COMMAND: RefCell<Option<Command>> = const { RefCell::new(None) };
    static ROWS: RefCell<Option<Completions>> = const { RefCell::new(None) };
    static ACCOUNT: Cell<Option<u64>> = const { Cell::new(None) };
}

pub(super) fn current_account() -> Option<u64> {
    host::current_user().filter(|&id| id != 0)
}

fn clear_rows() {
    ACCOUNT.set(None);
    drop(ROWS.take());
}

fn refresh_rows(account: u64, aliases: &Aliases) -> Result<(), &'static str> {
    clear_rows();
    if current_account() != Some(account) {
        return Err(ACCOUNT_UNKNOWN);
    }
    let rows = aliases
        .rows()
        .map(|(name, emoji)| Completion {
            name: name.to_owned(),
            insert: emoji.to_owned(),
        })
        .collect::<Vec<_>>();
    if !rows.is_empty() {
        ROWS.set(Some(add_completions(&rows).map_err(|_| NO_COMPLETIONS)?));
    }
    ACCOUNT.set(Some(account));
    Ok(())
}

pub(super) fn load_aliases(account: u64) -> Result<Aliases, &'static str> {
    Aliases::from_storage(storage::get(&account_key(account)).as_deref())
}

fn load_active() {
    clear_rows();
    if let Some(account) = current_account()
        && let Ok(aliases) = load_aliases(account)
    {
        let _ = refresh_rows(account, &aliases);
    }
}

fn text_option(name: &str, description: &str, max_length: u32) -> CommandOption {
    CommandOption {
        name: name.to_owned(),
        description: description.to_owned(),
        kind: OptionKind::Text,
        required: true,
        max_length: Some(max_length),
        ..Default::default()
    }
}

fn shape() -> CommandShape {
    let subcommand = |name: &str, description: &str, options| {
        Branch::Subcommand(Subcommand {
            name: name.to_owned(),
            description: description.to_owned(),
            options,
        })
    };
    let name = || text_option("nom", "Alias de 2 à 32 lettres, chiffres ou underscores", 128);
    CommandShape::Subcommands(vec![
        subcommand("ajouter", "Enregistrer un alias local", vec![
            name(),
            text_option("emoji", "Un seul émoji Unicode ou un code Discord", 57),
        ]),
        subcommand("lister", "Afficher les alias du compte", vec![]),
        subcommand("retirer", "Retirer un alias local", vec![name()]),
    ])
}

fn argument<'a>(invocation: &'a Invocation, name: &str) -> Option<&'a str> {
    invocation.arguments.iter().find_map(|argument| {
        if argument.name == name
            && let OptionValue::Text(value) = &argument.value
        {
            return Some(value.as_str());
        }
        None
    })
}

fn manage_aliases(invocation: &Invocation) -> Result<String, &'static str> {
    let Some(account) = current_account() else {
        clear_rows();
        return Err(ACCOUNT_UNKNOWN);
    };
    if ACCOUNT.get() != Some(account) {
        clear_rows();
    }
    let mut aliases = load_aliases(account)?;
    let [action] = invocation.path.as_slice() else {
        return Err("Choisis ajouter, lister ou retirer.");
    };
    let response = match action.as_str() {
        "ajouter" => {
            let name = argument(invocation, "nom").ok_or("Indique un nom d’alias.")?;
            let emoji = argument(invocation, "emoji").ok_or("Choisis un seul émoji Unicode ou un code Discord.")?;
            aliases.insert(name, emoji)?;
            "Alias enregistré."
        }
        "retirer" => {
            let name = argument(invocation, "nom").ok_or("Indique un nom d’alias.")?;
            aliases.remove(name)?;
            "Alias retiré."
        }
        "lister" => {
            if ACCOUNT.get() != Some(account) {
                let _ = refresh_rows(account, &aliases);
            }
            if current_account() != Some(account) {
                return Err(ACCOUNT_UNKNOWN);
            }
            let text = aliases.rows().map(|(name, emoji)| format!("`:{name}:` {emoji}")).collect::<Vec<_>>();
            return Ok(if text.is_empty() { "Aucun alias sur ce compte.".to_owned() } else { text.join("\n") });
        }
        _ => return Err("Choisis ajouter, lister ou retirer."),
    };
    save_aliases(account, &aliases, response)
}

pub(super) fn save_aliases(account: u64, aliases: &Aliases, response: &'static str) -> Result<String, &'static str> {
    if current_account() != Some(account) {
        clear_rows();
        return Err(ACCOUNT_UNKNOWN);
    }
    storage::set(&account_key(account), &aliases.to_storage()).map_err(|_| "Impossible d’enregistrer les alias.")?;
    let availability = refresh_rows(account, aliases);
    if current_account() != Some(account) {
        return Err(ACCOUNT_UNKNOWN);
    }
    Ok(match availability {
        Ok(()) => response.to_owned(),
        Err(_) => format!("{response} {NO_COMPLETIONS}"),
    })
}

struct MidnightcordEmojiAliases;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Ajoute des alias d’émojis Unicode et de serveur à l’autocomplétion du composeur.",
    version: "0.1.0",
    author: "Midnightcord, port de FavEmojiFirst",
    enabled: false,
)]
impl Plugin for MidnightcordEmojiAliases {
    async fn init() -> Result<(), String> {
        settings_ui::register();
        let command = declare_command(
            MANAGEMENT,
            "midnightcord-emoji-alias",
            "Gérer les alias d’émojis de ce compte",
            None,
            &shape(),
        );
        COMMAND.set(command.ok());
        load_active();
        Ok(())
    }

    async fn account_switched(user: u64) {
        settings_ui::close();
        if current_account() == Some(user) {
            load_active();
        } else {
            clear_rows();
        }
    }

    async fn setting_pressed(key: String) {
        settings_ui::setting_pressed(&key);
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        settings_ui::handle(tag, event).await;
    }

    async fn invoked(tag: u32, invocation: Invocation, place: Place) -> Outcome {
        if tag != MANAGEMENT {
            return Outcome::None;
        }
        if place.channel.is_none() || current_place().channel != place.channel {
            return Outcome::Reply("Reviens au salon où tu as lancé la commande.".to_owned());
        }
        Outcome::Reply(manage_aliases(&invocation).unwrap_or_else(str::to_owned))
    }
}
