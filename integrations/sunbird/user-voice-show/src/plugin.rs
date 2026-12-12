/*
 * Midnightcord port of UserVoiceShow for the Sunbird Rust SDK.
 * Classic UserVoiceShow by Nuckyz, LordElias, omaw and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::cell::RefCell;

use crate::roster::{Badge, Change, Roster};
use crate::voice_batch::{BatchSubscription, VoiceValue, read_batch, read_voice_state};
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::{Kind, Value},
    ui::{Decorator, Glyph, GlyphArt, Piece, Rendered, decorate},
};
use sunbird_sdk::{Decoration, Event};

const VOICE: u32 = 0;
const MEMBERS: u32 = 1;
const MESSAGES: u32 = 2;

const SPEAKER_ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M3 9h4l5-4v14l-5-4H3zM15 8a4.5 4.5 0 0 1 0 8v-2a2.5 2.5 0 0 0 0-4zm2-3a8 8 0 0 1 0 14v-2.2a6 6 0 0 0 0-9.6z"/></svg>"#;
const MUTED_ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M10 5a2 2 0 0 1 4 0v5l-4-4zM7 10H5a7 7 0 0 0 6 7v3H8v2h8v-2h-3v-3l1-.3-1.6-1.6A5 5 0 0 1 7 10zm10 0h2a7 7 0 0 1-.7 3.1l-1.5-1.5a5 5 0 0 0 .2-1.6zM2.3 4l1.4-1.4 17.7 17.7-1.4 1.4z"/></svg>"#;
const DEAF_ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 3a9 9 0 0 1 9 9v5h-3v-5a6 6 0 0 0-9.3-5L7.3 5.5A9 9 0 0 1 12 3zM3 12c0-1.7.5-3.3 1.3-4.7L6 9a6 6 0 0 0-1 3v5h3v3H5a2 2 0 0 1-2-2zm17 8-2.6-2.6H16V20zM2.3 4l1.4-1.4 17.7 17.7-1.4 1.4z"/></svg>"#;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "showInMemberList", title = "Afficher dans la liste des membres", default = true)]
    show_in_member_list: bool,
    #[setting(key = "showInMessages", title = "Afficher à côté des auteurs de messages", default = true)]
    show_in_messages: bool,
}

#[derive(Default)]
struct State {
    subscription: Option<Subscription>,
    batch: BatchSubscription<Subscription>,
    members: Option<Decorator>,
    messages: Option<Decorator>,
    roster: Roster,
}

impl State {
    fn update_placements(&mut self, options: Options) {
        update_placement(&mut self.members, options.show_in_member_list, MEMBERS, Decoration::MemberName);
        update_placement(&mut self.messages, options.show_in_messages, MESSAGES, Decoration::AuthorName);
        if !self.has_placement() {
            self.roster.clear();
        }
        self.refresh_batch();
    }

    fn has_placement(&self) -> bool {
        self.members.is_some() || self.messages.is_some()
    }

    fn refresh_batch(&mut self) {
        let scope = self.roster.scope().filter(|_| self.has_placement());
        self.batch.update(scope, |tag| {
            // Some batches identify the guild per row instead of on the envelope.
            let filter = Filter { channel: None, guild: None, author: None };
            subscribe(tag, Event::VoiceStateUpdateBatch.name(), filter).ok()
        });
    }

    fn invalidate(&self, change: Change) {
        let user = match change {
            Change::None => return,
            Change::One(user) => Some(user),
            Change::All => None,
        };
        for decorator in [&self.members, &self.messages].into_iter().flatten() {
            decorator.invalidate(user);
        }
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

fn update_placement(current: &mut Option<Decorator>, enabled: bool, tag: u32, kind: Decoration) {
    if !enabled {
        *current = None;
    } else if current.is_none() {
        *current = decorate(tag, kind.name(), 0).ok();
    }
}

fn current_account() -> Option<u64> {
    host::current_user().filter(|&id| id != 0)
}

impl VoiceValue for Value {
    fn field(&self, key: &str) -> Option<Self> {
        self.get(key)
    }

    fn array_items(&self) -> Option<Vec<Self>> {
        (self.kind() == Kind::Array).then(|| self.items())
    }

    fn id(&self) -> Option<u64> {
        self.unsigned().filter(|&id| id != 0)
    }

    fn is_null(&self) -> bool { self.kind() == Kind::Null }

    fn is_true(&self) -> bool { self.boolean() == Some(true) }
}

struct MidnightcordUserVoiceShow;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [gateway],
    enabled: false,
    description: "Affiche l’état vocal des participants à l’appel du compte actif.",
    author: "Midnightcord, port de UserVoiceShow par Nuckyz, LordElias et omaw",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordUserVoiceShow {
    async fn init() -> Result<(), String> {
        let sub = subscribe(VOICE, Event::VoiceStateUpdate.name(), Filter { channel: None, guild: None, author: None })?;
        STATE.with_borrow_mut(|state| {
            state.subscription = Some(sub);
            state.roster.set_account(current_account());
            state.update_placements(Options::load());
        });
        Ok(())
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        STATE.with_borrow_mut(|state| {
            let change = state.roster.set_account(current_account());
            state.invalidate(change);
            if !state.has_placement() {
                return;
            }
            if tag == VOICE {
                if let Some((user, voice)) = read_voice_state(&payload.json()) {
                    let change = state.roster.observe(user, voice);
                    state.invalidate(change);
                }
            } else if let Some(scope) = state.roster.scope()
                && state.batch.owns(tag, scope)
                && payload.event() == Event::VoiceStateUpdateBatch.name()
                && let Some(rows) = read_batch(payload.json(), scope.1)
            {
                let change = state.roster.observe_peers(scope, &rows);
                state.invalidate(change);
            }
            state.refresh_batch();
        });
    }

    async fn account_switched(_user: u64) {
        STATE.with_borrow_mut(|state| {
            let change = state.roster.clear();
            state.roster.set_account(current_account());
            state.invalidate(change);
            state.refresh_batch();
        });
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        STATE.with_borrow_mut(|state| {
            let change = state.roster.set_account(current_account());
            state.invalidate(change);
            state.update_placements(options);
        });
    }

    fn render(_tag: u32, user: u64) -> Option<Rendered> {
        let badge = STATE.with_borrow(|state| state.roster.badge(current_account(), user))?;
        let (icon, color) = match badge {
            Badge::Connected => (SPEAKER_ICON, 0xff23a55a),
            Badge::Muted => (MUTED_ICON, 0xfff23f43),
            Badge::Deafened => (DEAF_ICON, 0xfff23f43),
        };
        Some(Rendered {
            pieces: vec![Piece {
                text: String::new(),
                color: None,
                icons: vec![Glyph { art: GlyphArt::Svg(icon.into()), color: Some(color), uri: None }],
            }],
            tint: None,
        })
    }
}
