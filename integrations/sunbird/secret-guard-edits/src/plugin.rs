/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use exports::sunbird::plugin::discord_write_handler::RequestVerdict;
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Route},
    discord_write::intercept_requests,
    entities::Body,
    host,
    json::Kind as JsonKind,
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    ui::toast,
};
use sunbird_sdk::Api;

use crate::detector::Detector;
use crate::edits::{EditBlock, EditContent, inspect_edit, matches_edit};
use crate::pending_notice::PendingNotice;

const EDIT: u32 = 1;
const SHOW_NOTICE: u32 = 1;
const ENABLED: &str = "secretGuardEditsEnabled";

struct Guard {
    detector: Detector,
    notices: PendingNotice<EditBlock>,
    hook: Option<Interceptor>,
}

thread_local! {
    static GUARD: RefCell<Option<Guard>> = const { RefCell::new(None) };
}

fn enabled() -> bool {
    matches!(get(ENABLED), Value::Switch(true))
}

fn update_hook() {
    let enabled = enabled();
    GUARD.with_borrow_mut(|guard| {
        let Some(guard) = guard else { return };
        guard.notices.invalidate();
        if !enabled {
            guard.hook = None;
        } else if guard.hook.is_none() {
            guard.hook = Some(intercept_requests(EDIT, &Route {
                method: Some(Method::Patch),
                endpoint: Api::Message.into(),
            }));
        }
    });
}

fn read_content(body: &Body) -> EditContent {
    let Some(value) = body.json().filter(|value| matches!(value.kind(), JsonKind::Object)) else {
        return EditContent::Unreadable;
    };
    match value.get("content") {
        None => EditContent::Unchanged,
        Some(content) if matches!(content.kind(), JsonKind::Null) => EditContent::Unchanged,
        Some(content) => content.text().map_or(EditContent::Unreadable, EditContent::Text),
    }
}

struct MidnightcordSecretGuardEdits;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [discord_write],
    enabled: false,
    description: "Vérifie localement le texte des modifications de messages Discord.",
    author: "Midnightcord, port de SecretGuard",
    version: "0.1.0",
)]
impl Plugin for MidnightcordSecretGuardEdits {
    async fn init() -> Result<(), String> {
        let detector = Detector::new().map_err(|_| "Impossible d’initialiser les règles de SecretGuard.".to_owned())?;
        define(&[Spec {
            key: ENABLED.to_owned(),
            title: "Bloquer les secrets dans les modifications de messages".to_owned(),
            description: Some("Vérifie le texte des modifications JSON dans Discord.".to_owned()),
            kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
        }]);
        GUARD.replace(Some(Guard { detector, notices: PendingNotice::default(), hook: None }));
        update_hook();
        Ok(())
    }

    async fn setting_changed(_key: String, _value: Value) {
        update_hook();
    }

    async fn account_switched(_user: u64) {
        GUARD.with_borrow_mut(|guard| {
            if let Some(guard) = guard {
                guard.notices.invalidate();
            }
        });
    }

    fn discord_request(tag: u32, request: Request, body: &Body) -> RequestVerdict {
        if tag != EDIT || !matches_edit(matches!(request.method, Method::Patch), request.endpoint.as_deref(),
            request.channel, request.message) || !enabled() {
            return RequestVerdict::Keep;
        }
        let notice = GUARD.with_borrow(|guard| inspect_edit(&guard.as_ref()?.detector, read_content(body)));
        let Some(notice) = notice else { return RequestVerdict::Keep };
        if let Some(ticket) = GUARD.with_borrow_mut(|guard| guard.as_mut()?.notices.enqueue(host::current_user(), notice)) {
            host::defer(SHOW_NOTICE, ticket);
        }
        RequestVerdict::Drop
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
