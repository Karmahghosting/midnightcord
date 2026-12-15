/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use sunbird::plugin::{
    types::Icon,
    ui::{Action, Choice, MenuAction, MenuTarget, add_menu_action, copy, toast},
};

use crate::{MIN_USER_ID, profile_url};

const COPY_PROFILE_LINK: u32 = 1;

thread_local! {
    static MENU: RefCell<Option<Action>> = const { RefCell::new(None) };
}

struct MidnightcordCopyUserUrls;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    enabled: false,
    description: "Copie le lien d’un profil Discord depuis le menu utilisateur.",
    author: "Midnightcord, port de CopyUserURLs par castdrian",
    version: "0.1.0",
)]
impl Plugin for MidnightcordCopyUserUrls {
    async fn init() -> Result<(), String> {
        let menu = add_menu_action(
            COPY_PROFILE_LINK,
            MenuTarget::User,
            &MenuAction {
                row: Choice {
                    label: "Copier le lien du profil".to_owned(),
                    icon: Some(Icon::Mana("Link".to_owned())),
                    danger: false,
                },
                priority: 0,
                conditional: true,
                children: Vec::new(),
            },
        ).map_err(|error| error.name().to_owned())?;
        MENU.set(Some(menu));
        Ok(())
    }

    fn menu_action_visible(tag: u32, target: MenuTarget, id: u64) -> bool {
        tag == COPY_PROFILE_LINK && matches!(target, MenuTarget::User) && id >= MIN_USER_ID
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, id: u64) {
        if tag != COPY_PROFILE_LINK || child.is_some() || !matches!(target, MenuTarget::User) {
            return;
        }
        if let Some(link) = profile_url(id) {
            copy(&link);
            toast("Lien du profil copié.");
        }
    }
}
