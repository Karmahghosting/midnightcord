/*
 * Midnightcord port of the native voice channel search workflow.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

mod selection;

use std::cell::RefCell;

use selection::{Scope, SelectionError, VOICE_CHANNEL_TYPES, selected_channel};
use sunbird::plugin::{
    commands::{Command, CommandOption, CommandShape, Invocation, OptionKind, OptionValue, Outcome, declare_command},
    host::current_user,
    types::Place,
    ui::current_place,
};

const SEARCH: u32 = 1;
const OPTION: &str = "salon";

thread_local! {
    static COMMAND: RefCell<Option<Command>> = const { RefCell::new(None) };
}

impl From<Place> for Scope {
    fn from(place: Place) -> Self {
        Self { guild: place.guild, channel: place.channel }
    }
}

struct MidnightcordVoiceChannelSearch;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [],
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
        let selection = selected_channel(place.into(), current_place().into(), selected);
        if current_user() != Some(account) {
            return Outcome::None;
        }

        // Selection is offered by the host. A supplied ID is never looked up, expanded,
        // converted to a channel mention or used to trigger a call.
        let answer = match selection {
            Ok(id) => format!("Salon sélectionné, identifiant {id}."),
            Err(SelectionError::NoServer) => "Ouvre la commande depuis un salon de serveur.".to_owned(),
            Err(SelectionError::ContextChanged) => "Le salon actif a changé. Relance la recherche.".to_owned(),
            Err(SelectionError::NoChannel) => "Choisis un salon vocal dans la liste Discord.".to_owned(),
        };
        Outcome::Reply(answer)
    }
}
