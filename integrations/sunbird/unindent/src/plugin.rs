/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::messages_handler::Verdict;
use sunbird::plugin::{
    messages::{SendHook, hook_send},
    types::Place,
};

use crate::indent::unindent_message;

const SEND: u32 = 1;

thread_local! {
    static HOOK: RefCell<Option<SendHook>> = const { RefCell::new(None) };
}

struct MidnightcordUnindent;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [messages],
    enabled: false,
    description: "Retire l’indentation commune des blocs de code à l’envoi depuis le composeur.",
    author: "Midnightcord, port de Unindent par Ven",
    version: "0.1.0",
)]
impl Plugin for MidnightcordUnindent {
    async fn init() -> Result<(), String> {
        HOOK.set(Some(hook_send(SEND)));
        Ok(())
    }

    fn send(tag: u32, text: String, _place: Place) -> Verdict {
        if tag != SEND { return Verdict::Keep; }
        unindent_message(&text).map_or(Verdict::Keep, Verdict::Replace)
    }
}
