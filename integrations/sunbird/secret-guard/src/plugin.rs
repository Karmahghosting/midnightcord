/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::messages_handler::Verdict;
use sunbird::plugin::{
    host,
    messages::{SendHook, hook_send},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    types::Place,
    ui::toast,
};

use crate::detector::Detector;
use crate::notice::Notice;
use crate::pending_notice::PendingNotice;

const SEND: u32 = 1;
const SHOW_NOTICE: u32 = 1;
const ENABLED: &str = "secretGuardEnabled";

struct Guard {
    detector: Detector,
    notices: PendingNotice<Notice>,
    _hook: SendHook,
}

thread_local! {
    static GUARD: RefCell<Option<Guard>> = const { RefCell::new(None) };
}

fn enabled() -> bool {
    matches!(get(ENABLED), Value::Switch(true))
}

fn clear_notice() {
    GUARD.with_borrow_mut(|guard| {
        if let Some(guard) = guard {
            guard.notices.invalidate();
        }
    });
}

struct MidnightcordSecretGuard;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [messages],
    enabled: false,
    description: "Bloque le texte sensible reçu par le contrôle d’envoi du composeur Sunbird.",
    author: "Midnightcord, port de SecretGuard",
    version: "0.1.0",
)]
impl Plugin for MidnightcordSecretGuard {
    async fn init() -> Result<(), String> {
        let detector = Detector::new().map_err(|_| "Impossible d’initialiser les règles de SecretGuard.".to_owned())?;
        define(&[Spec {
            key: ENABLED.to_owned(),
            title: "Bloquer les secrets dans le texte envoyé".to_owned(),
            description: Some("Vérifie le texte reçu par le contrôle d’envoi du composeur.".to_owned()),
            kind: Kind::Switch(SwitchSpec { default: false, holds: None }),
        }]);
        GUARD.replace(Some(Guard { detector, notices: PendingNotice::default(), _hook: hook_send(SEND) }));
        Ok(())
    }

    async fn setting_changed(_key: String, _value: Value) {
        clear_notice();
    }

    async fn account_switched(_user: u64) {
        clear_notice();
    }

    fn send(tag: u32, text: String, _place: Place) -> Verdict {
        if tag != SEND || !enabled() {
            return Verdict::Keep;
        }
        GUARD.with_borrow_mut(|guard| {
            let Some(guard) = guard else { return Verdict::Drop };
            let Some(notice) = Notice::for_inspection(guard.detector.inspect(&text)) else { return Verdict::Keep };
            if let Some(ticket) = guard.notices.enqueue(host::current_user(), notice) {
                host::defer(SHOW_NOTICE, ticket);
            }
            // The public hook has no sending account. The selected account does
            // not prove which signed-in account made this request.
            Verdict::Drop
        })
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag != SHOW_NOTICE {
            return;
        }
        let account = host::current_user();
        let notice = GUARD.with_borrow_mut(|guard| guard.as_mut()?.notices.take(ticket, account));
        if enabled() && let Some(notice) = notice {
            toast(notice.message());
        }
    }
}
