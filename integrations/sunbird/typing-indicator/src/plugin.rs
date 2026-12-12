/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use crate::activity::{Activity, Scope};
use crate::foreground::{Foreground, Place, exact_guild};
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    log::{Level, write},
    stores::{Cell, sql},
    ui::{Decorator, Frames, Glyph, GlyphArt, Piece, Rendered, current_place, decorate},
};
use sunbird_sdk::{Decoration, Event};

const CHANNEL_ROW: u32 = 0;
const TICK: u32 = 1;
const TICK_MS: u32 = 1_000;
const FOREGROUND_SQL: &str = include_str!("foreground.sql");

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "includeCurrentChannel", title = "Afficher dans le salon ouvert", default = true)]
    include_current_channel: bool,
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
    tag: u32,
    selected: Option<u64>,
    include_current_channel: bool,
}

impl State {
    fn current_view(&self, place: Option<Place>, now: u64) -> Option<View> {
        let place = place?;
        let scope = self.foreground.scope(place, now)?;
        Some(View { scope, selected: place.channel })
    }

    fn update_view(&mut self, view: Option<View>) {
        let prior_selection = self.selected;
        self.selected = view.and_then(|view| view.selected);
        if self.activity.set_scope(view.map(|view| view.scope)) {
            self.subscriptions = None;
            if let Some(view) = view {
                self.subscribe(view.scope);
            }
            self.redraw(None);
        } else if !self.include_current_channel && prior_selection != self.selected {
            for channel in [prior_selection, self.selected].into_iter().flatten() {
                self.redraw(Some(channel));
            }
        }
    }

    fn subscribe(&mut self, scope: Scope) {
        let Some(tag) = self.tag.checked_add(1) else { return };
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
    version: "0.1.0",
    author: "Midnightcord, port de TypingIndicator par Nuckyz, fawn et Sqaaakoi",
    settings: Options,
    enabled: false,
)]
impl Plugin for MidnightcordTypingIndicator {
    async fn init() -> Result<(), String> {
        let decorator = decorate(CHANNEL_ROW, Decoration::ChannelEnd.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        let options = Options::load();
        STATE.with_borrow_mut(|state| {
            state.decorator = Some(decorator);
            state.include_current_channel = options.include_current_channel;
        });
        resolve_foreground().await;
        STATE.with_borrow_mut(|state| {
            state.update_view(state.current_view(foreground_place(), host::now()));
        });
        host::defer(TICK, 1);
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        STATE.with_borrow_mut(|state| {
            state.include_current_channel = options.include_current_channel;
            state.redraw(state.current_view(foreground_place(), host::now()).and_then(|view| view.selected));
        });
    }

    async fn account_switched(_user: u64) {
        STATE.with_borrow_mut(|state| {
            state.foreground.invalidate();
            state.update_view(None);
        });
    }

    async fn deferred(tag: u32, _id: u64) {
        if tag != TICK { return; }
        // The WIT has no place-change event. One timer handles cached rows and expirations.
        host::sleep(TICK_MS).await;
        resolve_foreground().await;
        STATE.with_borrow_mut(|state| {
            state.update_view(state.current_view(foreground_place(), host::now()));
            for channel in state.activity.expire(host::now()) {
                state.redraw(Some(channel));
            }
        });
        host::defer(TICK, 1);
    }

    fn render(tag: u32, channel: u64) -> Option<Rendered> {
        if tag != CHANNEL_ROW { return None; }
        let visible = STATE.with_borrow_mut(|state| {
            let Some(view) = state.current_view(foreground_place(), host::now()) else { return false };
            state.activity.register_row(view.scope, channel);
            (state.include_current_channel || view.selected != Some(channel))
                && state.activity.is_active(view.scope, channel, host::now())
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
            let view = state.current_view(foreground_place(), host::now());
            state.update_view(view);
            if state.subscriptions.is_none() || tag != state.tag { return; }
            let Some(view) = view else { return };
            if payload.guild() != Some(view.scope.guild) { return; }
            let Some(channel) = payload.channel().filter(|&id| id != 0) else { return };
            if !state.activity.has_row(view.scope, channel) { return; }
            let now = host::now();
            let redraw = match payload.event().as_str() {
                "TYPING_START" => {
                    let json = payload.json();
                    let Some(author) = json.get("user_id").and_then(|value| value.unsigned()) else { return };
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
