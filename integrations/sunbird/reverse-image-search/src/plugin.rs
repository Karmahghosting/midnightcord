/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use sunbird::plugin::{
    entities::{Message, MessageFlags},
    host::current_user,
    http::open_url,
    types::Icon,
    ui::{Action, Choice, MessageAction, add_message_action, choose, current_place, toast},
};

use crate::{
    message_menu_scope::Selection,
    search::{ENGINES, destination, external_address},
};

const MENU: u32 = 1;

#[derive(PartialEq, Eq)]
struct Offer {
    scope: Selection,
    address: String,
}

thread_local! {
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
    static CHOOSING: Cell<bool> = const { Cell::new(false) };
    static ACCOUNT_REVISION: Cell<u64> = const { Cell::new(0) };
}

fn visible_image(message: &Message) -> Option<Offer> {
    let account = current_user()?;
    let place = current_place();
    let scope = Selection::new(
        Some(account), place.channel, place.guild, message.channel(), message.guild(), message.id(),
    )?;
    if message.flags().intersects(
        MessageFlags::SUPPRESS_EMBEDS | MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL
            | MessageFlags::LOADING | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HAS_SNAPSHOT
            | MessageFlags::HIDDEN_SUSPENDED_USER,
    ) {
        return None;
    }
    let content = message.content()?;
    let address = external_address(&content)?;
    // Match the link against a visible image embed. Attachment and proxy URLs can be signed.
    let matched = message.embeds().into_iter().take(10).any(|embed| {
        embed.kind().as_deref() == Some("image")
            && (embed.url().as_deref() == Some(address)
                || embed.image().and_then(|image| image.url()).as_deref() == Some(address))
    });
    (matched && current_user() == Some(account)).then(|| Offer { scope, address: address.to_owned() })
}

struct MidnightcordReverseImageSearch;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [http],
    enabled: false,
    description: "Recherche une image publique depuis le menu de son message.",
    author: "Midnightcord, port de ReverseImageSearch",
    version: "0.1.0",
)]
impl Plugin for MidnightcordReverseImageSearch {
    async fn init() -> Result<(), String> {
        let action = add_message_action(MENU, &MessageAction {
            row: Choice {
                label: "Rechercher l’image sur le Web".to_owned(),
                icon: Some(Icon::Mana("MagnifyingGlass".to_owned())),
                danger: false,
            },
            priority: 0,
            conditional: true,
            children: Vec::new(),
        }).map_err(|error| error.name().to_owned())?;
        ACTION.set(Some(action));
        Ok(())
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        tag == MENU && visible_image(message).is_some()
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != MENU || child.is_some() {
            return;
        }
        let Some(offer) = visible_image(message) else { return; };
        if CHOOSING.replace(true) {
            return;
        }
        let revision = ACCOUNT_REVISION.get();
        let options = ENGINES.iter().map(|(label, _)| Choice {
            label: (*label).to_owned(),
            icon: None,
            danger: false,
        }).collect();
        let selected = choose(
            Some("Transmettre l’adresse de l’image à un moteur de recherche".to_owned()),
            None,
            options,
        ).await;
        CHOOSING.set(false);
        let Some(destination) = selected.and_then(|selected| destination(selected, &offer.address))
        else {
            return;
        };
        if ACCOUNT_REVISION.get() != revision || visible_image(message).as_ref() != Some(&offer) {
            return;
        }
        if open_url(&destination).is_err() {
            toast("Impossible d’ouvrir le moteur de recherche.");
        }
    }

    async fn account_switched(_user: u64) {
        ACCOUNT_REVISION.set(ACCOUNT_REVISION.get().wrapping_add(1));
    }
}
