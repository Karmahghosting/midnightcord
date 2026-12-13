/*
 * Midnightcord port of the native voice channel search workflow.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::cell::{Cell, RefCell};

use super::selection::{CacheWitness, Scope, Selection, SelectionError, VOICE_CHANNEL_TYPES};
use sunbird::plugin::{
    commands::{Command, CommandOption, CommandShape, Invocation, OptionKind, OptionValue, Outcome, declare_command},
    host::current_user,
    stores::{Cell as StoreCell, sql},
    types::Place,
    ui::current_place,
};

const SEARCH: u32 = 1;
const OPTION: &str = "salon";
const WITNESS_SQL: &str = concat!(
    "WITH active AS (",
    include_str!("../../typing-indicator/src/foreground.sql"),
    include_str!("selection-cache.sql"),
);

thread_local! {
    static COMMAND: RefCell<Option<Command>> = const { RefCell::new(None) };
    static ACCOUNT_EPOCH: Cell<u64> = const { Cell::new(0) };
}

impl From<Place> for Scope {
    fn from(place: Place) -> Self {
        Self { guild: place.guild, channel: place.channel }
    }
}

struct MidnightcordVoiceChannelSearch;

async fn cache_witness(account: u64, selection: Selection) -> Option<CacheWitness> {
    let rows = sql(WITNESS_SQL.to_owned(), vec![
        account.to_string(), selection.channel.to_string(), selection.selected.to_string(),
    ]).await.ok()?;
    let [row] = rows.rows.as_slice() else { return None; };
    let [StoreCell::Text(guild), StoreCell::Integer(voice)] = row.as_slice() else { return None; };
    CacheWitness::read(guild, *voice)
}

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [gateway],
    enabled: false,
    description: "Recherche les salons vocaux dans le sélecteur de Discord",
    author: "Midnightcord",
    version: "0.1.0",
)]
impl Plugin for MidnightcordVoiceChannelSearch {
    async fn init() -> Result<(), String> {
        let option = CommandOption {
            name: OPTION.to_owned(),
            description: "Chercher un salon vocal ou une conférence de ce serveur".to_owned(),
            kind: OptionKind::Channel,
            required: true,
            choices: Vec::new(),
            min_value: None,
            max_value: None,
            min_length: None,
            max_length: None,
            channel_types: VOICE_CHANNEL_TYPES.to_vec(),
            autocomplete: false,
        };
        let command = declare_command(
            SEARCH,
            "midnightcord-vocaux",
            "Retrouver un salon vocal de ce serveur",
            None,
            &CommandShape::Options(vec![option]),
        ).map_err(|error| format!("La recherche vocale n’a pas pu être enregistrée ({error:?})."))?;
        COMMAND.replace(Some(command));
        Ok(())
    }

    async fn invoked(tag: u32, invocation: Invocation, place: Place) -> Outcome {
        let Some(account) = current_user().filter(|&user| user != 0) else { return Outcome::None };
        let epoch = ACCOUNT_EPOCH.get();
        if tag != SEARCH || !invocation.path.is_empty() || invocation.arguments.len() != 1 {
            return Outcome::None;
        }
        let selected = match invocation.arguments.first() {
            Some(argument) if argument.name == OPTION => match argument.value {
                OptionValue::Channel(id) => Some(id),
                _ => None,
            },
            _ => None,
        };
        let selection = match Selection::new(place.into(), current_place().into(), selected) {
            Ok(selection) if current_user() == Some(account) => {
                let witness = cache_witness(account, selection).await;
                selection.finish(current_place().into(), witness)
            }
            Ok(_) => return Outcome::None,
            Err(error) => Err(error),
        };
        if current_user() != Some(account) || ACCOUNT_EPOCH.get() != epoch {
            return Outcome::None;
        }

        // The native picker returns a snowflake without its type. Verify that one cached row
        // before reporting the ID, without requesting other channels or triggering a call.
        let answer = match selection {
            Ok(id) => format!("Salon sélectionné, identifiant {id}."),
            Err(SelectionError::NoServer) => "Impossible de vérifier le serveur du salon actif.".to_owned(),
            Err(SelectionError::ContextChanged) => "Le salon actif a changé. Relance la recherche.".to_owned(),
            Err(SelectionError::NoChannel) => "Choisis un salon vocal dans la liste Discord.".to_owned(),
        };
        Outcome::Reply(answer)
    }

    async fn account_switched(_user: u64) {
        ACCOUNT_EPOCH.set(ACCOUNT_EPOCH.get().wrapping_add(1));
    }
}
