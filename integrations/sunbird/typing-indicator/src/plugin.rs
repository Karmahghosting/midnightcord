/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use crate::activity::{Activity, Scope};
use crate::blocked::{Blocked, Withheld, canonical_id, decode_rows};
use crate::foreground::{Foreground, Place, exact_guild};
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::Kind,
    log::{Level, write},
    stores::{Cell, sql},
    ui::{Decorator, Frames, Glyph, GlyphArt, Piece, Rendered, current_place, decorate},
};
use sunbird_sdk::{Decoration, Event};

const CHANNEL_ROW: u32 = 0;
const TICK: u32 = 1;
const READ_BLOCKED: u32 = 2;
const RELATIONSHIP_CHANGE: u32 = u32::MAX;
const TICK_MS: u32 = 1_000;
const FOREGROUND_SQL: &str = include_str!("foreground.sql");
const BLOCKED_SQL: &str = include_str!("blocked.sql");

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "includeCurrentChannel", title = "Afficher dans le salon ouvert", default = true)]
    include_current_channel: bool,
    #[setting(key = "includeBlockedUsers", title = "Inclure les utilisateurs bloqués", default = false)]
    include_blocked_users: bool,
}

#[derive(Clone, Copy)]
struct View {
    scope: Scope,
    selected: Option<u64>,
}

#[derive(Default)]
struct State {
    activity: Activity,
    foreground: Foreground,
    decorator: Option<Decorator>,
    subscriptions: Option<(Subscription, Option<Subscription>)>,
    relationship_subscriptions: Option<[Subscription; 3]>,
    blocked: Blocked,
    tag: u32,
    selected: Option<u64>,
    include_current_channel: bool,
    include_blocked_users: bool,
}

impl State {
    fn current_view(&self, place: Option<Place>, now: u64) -> Option<View> {
        let place = place?;
        let scope = self.foreground.scope(place, now)?;
        Some(View { scope, selected: place.channel })
    }

    fn update_view(&mut self, place: Option<Place>, now: u64) -> Option<View> {
        let view = self.current_view(place, now);
        let prior_selection = self.selected;
        self.selected = view.and_then(|view| view.selected);
        let scope = view.map(|view| view.scope);
        let scope_changed = self.activity.set_scope(scope);
        let filter_enabled = !self.include_blocked_users && self.relationship_subscriptions.is_some();
        let filter_account = place.filter(|_| filter_enabled).map(|place| place.account);
        let filter_changed = self.blocked.set_scope(filter_account, scope);
        let filter_expired = self.blocked.expire(now);
        if scope_changed {
            self.subscriptions = None;
            if let Some(view) = view {
                self.subscribe(view.scope);
            }
        }
        if scope_changed || filter_changed || filter_expired {
            self.redraw(None);
        } else if !self.include_current_channel && prior_selection != self.selected {
            for channel in [prior_selection, self.selected].into_iter().flatten() {
                self.redraw(Some(channel));
            }
        }
        self.schedule_blocked(now);
        view
    }

    fn subscribe(&mut self, scope: Scope) {
        let Some(tag) = self.tag.checked_add(1).filter(|&tag| tag != RELATIONSHIP_CHANGE) else { return };
        self.tag = tag;
        let filter = Filter { channel: None, guild: Some(scope.guild), author: None };
        match subscribe(tag, Event::TypingStart.name(), filter) {
            Ok(typing) => {
                let sent = subscribe(tag, Event::MessageCreate.name(), filter).ok();
                self.subscriptions = Some((typing, sent));
            }
            Err(error) => write(Level::Warn, &format!("Indicateur de saisie indisponible : {}", error.name())),
        }
    }

    fn schedule_blocked(&mut self, now: u64) {
        if let Some(ticket) = self.blocked.schedule(now) {
            host::defer(READ_BLOCKED, ticket);
        }
    }

    fn allows(&self, scope: Scope, author: u64, now: u64) -> bool {
        self.include_blocked_users || self.blocked.allows(scope, author, now)
    }

    fn relationship_changed(&mut self, payload: &Payload, account: u64, now: u64) {
        let event = payload.event();
        if self.include_blocked_users || self.relationship_subscriptions.is_none()
            || !matches!(event.as_str(), "RELATIONSHIP_ADD" | "RELATIONSHIP_UPDATE" | "RELATIONSHIP_REMOVE")
        {
            return;
        }
        let json = payload.json();
        let user = json.get("id").and_then(|id| canonical_id(&id.text()?)).filter(|&id| id != account);
        let kind = json.get("type").filter(|value| value.kind() == Kind::Number).and_then(|value| value.unsigned());
        let possible_block = event != Event::RelationshipRemove.name() && kind.is_none_or(|kind| kind == 2);
        match self.blocked.changed(possible_block, user) {
            Withheld::User(user) => for channel in self.activity.forget(|author| author != user) { self.redraw(Some(channel)); },
            Withheld::Everyone => {
                let _ = self.activity.forget(|_| false);
                self.redraw(None);
            }
            Withheld::None => (),
        }
        self.schedule_blocked(now);
    }

    fn redraw(&self, channel: Option<u64>) {
        if let Some(decorator) = &self.decorator {
            decorator.invalidate(channel);
        }
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
    static DOT_FRAMES: Vec<String> = dot_frames();
}

fn foreground_place() -> Option<Place> {
    let account = host::current_user().filter(|&id| id != 0)?;
    let place = current_place();
    (host::current_user() == Some(account)).then_some(Place {
        account,
        channel: place.channel.filter(|&id| id != 0),
        guild: place.guild.filter(|&id| id != 0),
    })
}

async fn resolve_foreground() {
    let place = foreground_place();
    let lookup = STATE.with_borrow(|state| place.and_then(|place| state.foreground.lookup(place, host::now())));
    if let Some(lookup) = lookup && let Some(channel) = lookup.place.channel {
        let args = vec![lookup.place.account.to_string(), channel.to_string()];
        let guild = sql(FOREGROUND_SQL.to_owned(), args).await.ok().and_then(|result| {
            let rows: Vec<_> = result.rows.iter().map(|row| match row.as_slice() {
                [Cell::Text(id)] => Some(id.as_str()),
                _ => None,
            }).collect();
            exact_guild(&rows)
        });
        let current = foreground_place();
        STATE.with_borrow_mut(|state| state.foreground.confirm(lookup, current, guild, host::now()));
    }
}

async fn load_blocked(ticket: u64) {
    let Some(read) = STATE.with_borrow(|state| state.blocked.request(ticket)) else { return };
    let place = foreground_place();
    let current = STATE.with_borrow(|state| state.current_view(place, host::now()));
    if current.map(|view| view.scope) != Some(read.scope) {
        STATE.with_borrow_mut(|state| state.update_view(place, host::now()));
        return;
    }
    let rows = sql(BLOCKED_SQL.to_owned(), vec![read.scope.account.to_string()]).await.ok();
    let confirmed = rows.as_ref().and_then(|rows| decode_rows(read.scope.account, rows.rows.iter().map(|row| {
        if let [Cell::Text(kind), Cell::Text(id)] = row.as_slice() { Some((kind.as_str(), id.as_str())) } else { None }
    })));
    STATE.with_borrow_mut(|state| {
        let now = host::now();
        let view = state.update_view(foreground_place(), now);
        if view.map(|view| view.scope) == Some(read.scope) && state.blocked.complete(read, confirmed, now) {
            let blocked = &state.blocked;
            let _ = state.activity.forget(|author| blocked.allows(read.scope, author, now));
            state.redraw(None);
        }
    });
}

fn dot_frames() -> Vec<String> {
    let heights = [12, 10, 8, 10, 12, 12];
    (0..heights.len()).map(|frame| {
        let [a, b, c] = [0, 2, 4].map(|offset| heights[(frame + offset) % heights.len()]);
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="5" cy="{a}" r="2"/><circle cx="12" cy="{b}" r="2"/><circle cx="19" cy="{c}" r="2"/></svg>"#)
    }).collect()
}

struct MidnightcordTypingIndicator;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [gateway],
    description: "Affiche des points quand quelqu’un écrit dans un salon déjà affiché du serveur actif.",
    version: "0.1.1",
    author: "Midnightcord, port de TypingIndicator par Nuckyz, fawn et Sqaaakoi",
    settings: Options,
    enabled: false,
)]
impl Plugin for MidnightcordTypingIndicator {
    async fn init() -> Result<(), String> {
        let decorator = decorate(CHANNEL_ROW, Decoration::ChannelEnd.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        let options = Options::load();
        let filter = Filter { channel: None, guild: None, author: None };
        let relationships = [Event::RelationshipAdd, Event::RelationshipUpdate, Event::RelationshipRemove].into_iter()
            .filter_map(|event| subscribe(RELATIONSHIP_CHANGE, event.name(), filter).ok())
            .collect::<Vec<_>>().try_into().ok();
        STATE.with_borrow_mut(|state| {
            state.decorator = Some(decorator);
            state.include_current_channel = options.include_current_channel;
            state.include_blocked_users = options.include_blocked_users;
            state.relationship_subscriptions = relationships;
        });
        resolve_foreground().await;
        STATE.with_borrow_mut(|state| {
            state.update_view(foreground_place(), host::now());
        });
        host::defer(TICK, 1);
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        STATE.with_borrow_mut(|state| {
            let blocked_changed = state.include_blocked_users != options.include_blocked_users;
            state.include_current_channel = options.include_current_channel;
            state.include_blocked_users = options.include_blocked_users;
            let now = host::now();
            let view = state.update_view(foreground_place(), now);
            state.redraw(if blocked_changed { None } else { view.and_then(|view| view.selected) });
        });
    }

    async fn account_switched(_user: u64) {
        STATE.with_borrow_mut(|state| {
            state.foreground.invalidate();
            state.update_view(None, host::now());
        });
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag == READ_BLOCKED {
            load_blocked(ticket).await;
            return;
        }
        if tag != TICK { return; }
        // The WIT has no place-change event. One timer handles cached rows and expirations.
        host::sleep(TICK_MS).await;
        resolve_foreground().await;
        STATE.with_borrow_mut(|state| {
            let now = host::now();
            state.update_view(foreground_place(), now);
            for channel in state.activity.expire(now) {
                state.redraw(Some(channel));
            }
        });
        host::defer(TICK, 1);
    }

    fn render(tag: u32, channel: u64) -> Option<Rendered> {
        if tag != CHANNEL_ROW { return None; }
        let visible = STATE.with_borrow_mut(|state| {
            let now = host::now();
            let Some(view) = state.current_view(foreground_place(), now) else { return false };
            state.activity.register_row(view.scope, channel);
            (state.include_current_channel || view.selected != Some(channel))
                && state.activity.is_active(view.scope, channel, now, |author| state.allows(view.scope, author, now))
        });
        visible.then(|| Rendered {
            pieces: vec![Piece {
                text: "Quelqu’un écrit".to_owned(),
                color: None,
                icons: vec![Glyph {
                    art: GlyphArt::Frames(Frames { svgs: DOT_FRAMES.with(Clone::clone), frame_ms: 125 }),
                    color: Some(0xffc4c9d0),
                    uri: None,
                }],
            }],
            tint: None,
        })
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        STATE.with_borrow_mut(|state| {
            let now = host::now();
            let place = foreground_place();
            let view = state.update_view(place, now);
            if tag == RELATIONSHIP_CHANGE {
                if let Some(place) = place { state.relationship_changed(payload, place.account, now); }
                return;
            }
            if state.subscriptions.is_none() || tag != state.tag { return; }
            let Some(view) = view else { return };
            if payload.guild() != Some(view.scope.guild) { return; }
            let Some(channel) = payload.channel().filter(|&id| id != 0) else { return };
            if !state.activity.has_row(view.scope, channel) { return; }
            let redraw = match payload.event().as_str() {
                "TYPING_START" => {
                    let json = payload.json();
                    let Some(author) = json.get("user_id").and_then(|value| value.unsigned()) else { return };
                    if !state.allows(view.scope, author, now) { return; }
                    let Some(seconds) = json.get("timestamp").and_then(|value| value.unsigned()) else { return };
                    state.activity.typing(view.scope, channel, author, seconds, now)
                }
                "MESSAGE_CREATE" => {
                    let Some(author) = payload.author().filter(|&id| id != 0) else { return };
                    state.activity.sent(view.scope, channel, author, now)
                }
                _ => false,
            };
            if redraw { state.redraw(Some(channel)); }
        });
    }
}
