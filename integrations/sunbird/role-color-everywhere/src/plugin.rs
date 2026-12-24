/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use sunbird::plugin::{tweaks::{Held, take}, ui::toast};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "chatMentions", title = "Mentions dans les messages et le composeur", default = true)]
    mentions: bool,
    #[setting(key = "memberList", title = "En-têtes de rôles dans la liste des membres", default = true)]
    members: bool,
    #[setting(key = "voiceUsers", title = "Participants des salons vocaux", default = true)]
    voice: bool,
    #[setting(key = "reactorsList", title = "Personnes ayant réagi à un message", default = true)]
    reactors: bool,
    #[setting(key = "pollResults", title = "Participants aux sondages", default = true)]
    voters: bool,
}

thread_local! {
    static HELD: RefCell<[Option<Held>; PLACES.len()]> = const { RefCell::new([const { None }; PLACES.len()]) };
}

fn refresh(options: Options) -> Result<(), String> {
    let enabled = [options.mentions, options.members, options.voice, options.reactors, options.voters];
    let missing = HELD.with_borrow_mut(|held| reconcile(held, enabled, take));
    if missing.is_empty() { return Ok(()); }
    let message = format!("Couleurs de rôle indisponibles ici · {}", missing.join(", "));
    if HELD.with_borrow(|held| held.iter().all(Option::is_none)) { return Err(message); }
    toast(&message);
    Ok(())
}

struct MidnightcordRoleColorEverywhere;

#[sunbird_sdk::plugin(
    platform: "windows",
    enabled: false,
    grants: [],
    settings: Options,
    description: "Utilise la couleur du rôle dans les mentions, la liste des membres, le vocal, les réactions et les sondages.",
    author: "Midnightcord, port de RoleColorEverywhere",
    version: "0.1.0",
)]
impl Plugin for MidnightcordRoleColorEverywhere {
    async fn init() -> Result<(), String> {
        refresh(Options::load())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(message) = refresh(options) { toast(&message); }
    }
}
