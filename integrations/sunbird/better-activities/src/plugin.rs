/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use crate::activity::{Activities, Activity, Kind as Category, PAGE_TAGS, Scope, carousel_index, icons};
use crate::blocked::{Blocked, Withheld, canonical_id, decode_rows};
use crate::foreground::{Foreground, Place, exact_guild};
use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::Kind,
    log::{Level, write},
    stores::{Cell, sql},
    ui::{
        Action, Align, Button, ButtonStyle, Choice, Component, Decorator, Glyph, GlyphArt, MenuAction,
        MenuTarget, Mounted, Node, Piece, Rendered, Space, Stack, Text, TextStyle,
        UiError, add_menu_action, current_place, decorate, open_page, toast,
    },
};
use sunbird_sdk::{Decoration, Event};

const MEMBERS: u32 = 1;
const MENU: u32 = 2;
const TICK: u32 = 3;
const RELATIONSHIP: u32 = u32::MAX;
const FOREGROUND_SQL: &str = include_str!("../../typing-indicator/src/foreground.sql");
const BLOCKED_SQL: &str = include_str!("blocked.sql");

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "memberList", title = "Afficher des icônes dans la liste des membres", default = true)]
    member_list: bool,
    #[setting(key = "specialFirst", title = "Afficher Spotify et Twitch en premier", default = true)]
    special_first: bool,
    #[setting(key = "userPopout", title = "Proposer les détails dans le menu utilisateur", default = true)]
    user_popout: bool,
    #[setting(key = "carousel", title = "Parcourir les activités en carrousel", description = "Désactive cette option pour afficher toutes les activités en liste.", default = true)]
    carousel: bool,
    #[setting(key = "removeGameActivityStatus", title = "Masquer les jeux dans les activités Midnightcord", default = false)]
    hide_games: bool,
}

struct Carousel {
    index: usize,
    count: usize,
    heading: Node,
    subtitle: Node,
}

struct Page {
    scope: Scope,
    user: u64,
    tag: u32,
    carousel: Option<Carousel>,
    _mounted: Mounted,
}

#[derive(Default)]
struct State {
    activities: Activities,
    foreground: Foreground,
    blocked: Blocked,
    decorator: Option<Decorator>,
    _menu: Option<Action>,
    _relationships: Vec<Subscription>,
    presence: Option<Subscription>,
    generation: u32,
    member_list: bool,
    special_first: bool,
    user_popout: bool,
    carousel: bool,
    hide_games: bool,
    offered: Option<(Scope, u64)>,
    page: Option<Page>,
    page_tag: u32,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

fn place() -> Option<Place> {
    let account = host::foreground_user().filter(|&id| id != 0)?;
    let selection = current_place();
    (host::current_user() == Some(account)).then_some(Place {
        account,
        guild: selection.guild.filter(|&id| id != 0),
        channel: selection.channel.filter(|&id| id != 0),
    })
}

impl State {
    fn options(&mut self, options: Options) {
        self.member_list = options.member_list;
        self.special_first = options.special_first;
        self.user_popout = options.user_popout;
        self.carousel = options.carousel;
        self.hide_games = options.hide_games;
        self.redraw(None);
    }

    fn redraw(&mut self, user: Option<u64>) {
        if self.offered.is_some_and(|(_, id)| user.is_none_or(|user| id == user)) {
            self.offered = None;
        }
        if self.page.as_ref().is_some_and(|page| user.is_none_or(|user| page.user == user)) {
            self.page = None;
        }
        if let Some(decorator) = &self.decorator { decorator.invalidate(user); }
    }

    fn select(&mut self, current: Option<Place>, now: u64) {
        let scope = current.and_then(|place| self.foreground.scope(place, now));
        let changed = self.activities.select(scope);
        if changed {
            self.presence = None;
            if let Some(scope) = scope
                && let Some(tag) = self.generation.checked_add(1).filter(|&tag| tag != RELATIONSHIP)
            {
                self.generation = tag;
                let filter = Filter { channel: None, guild: Some(scope.guild), author: None };
                match subscribe(tag, Event::PresenceUpdate.name(), filter) {
                    Ok(sub) => self.presence = Some(sub),
                    Err(error) => write(Level::Warn, &format!("Activités indisponibles ({})", error.name())),
                }
            }
        }
        let filter_changed = self.blocked.set_scope(current.map(|place| place.account), scope);
        let expired = self.blocked.expire(now);
        if changed || filter_changed || expired { self.redraw(None); }
    }

    fn current(&self, now: u64) -> Option<Scope> {
        let scope = self.foreground.scope(place()?, now)?;
        (self.activities.scope == Some(scope)).then_some(scope)
    }

    fn visible(&self, scope: Scope, user: u64, now: u64) -> Vec<&Activity> {
        if !self.blocked.allows(scope, user, now) { return Vec::new(); }
        let mut items = self.activities.visible(scope, user, self.special_first, now);
        if self.hide_games { items.retain(|item| item.kind != Category::Game); }
        items
    }

    fn relationship(&mut self, payload: &Payload) {
        let data = payload.json();
        let user = data.get("id").and_then(|id| canonical_id(&id.text()?));
        let kind = data.get("type").filter(|value| value.kind() == Kind::Number).and_then(|value| value.unsigned());
        let ignored = data.get("user_ignored").is_some_and(|value| value.boolean() != Some(false));
        let hidden = payload.event() != Event::RelationshipRemove.name() && (ignored || kind.is_none_or(|kind| kind == 2));
        match self.blocked.changed(hidden, user) {
            Withheld::User(user) => {
                self.activities.remove(user);
                self.redraw(Some(user));
            }
            Withheld::Everyone => {
                self.activities.retain(|_| false);
                self.redraw(None);
            }
            Withheld::None => {}
        }
    }

    fn observe(&mut self, tag: u32, payload: &Payload, now: u64) {
        if tag != self.generation || self.presence.is_none() || payload.event() != Event::PresenceUpdate.name() {
            return;
        }
        let Some(scope) = self.current(now) else { return };
        if payload.guild() != Some(scope.guild) { return; }
        let data = payload.json();
        let Some(user) = data.get("user").and_then(|value| value.get("id")).and_then(|id| canonical_id(&id.text()?)) else { return };
        if !self.blocked.allows(scope, user, now) { return; }
        let raw = data.to_text();
        let updated = if raw.len() <= 32_768 && let Ok(event) = serde_json::from_str(&raw) {
            self.activities.apply(scope, user, &event, now)
        } else {
            self.activities.remove(user)
        };
        if updated { self.redraw(Some(user)); }
    }
}

async fn refresh() {
    if !STATE.with_borrow(|state| state.user_popout || state.member_list) {
        STATE.with_borrow_mut(|state| state.select(None, host::now()));
        return;
    }
    let lookup = STATE.with_borrow(|state| state.foreground.lookup(place()?, host::now()));
    if let Some(lookup) = lookup && let Some(channel) = lookup.place.channel {
        let args = vec![lookup.place.account.to_string(), channel.to_string()];
        let guild = sql(FOREGROUND_SQL.to_owned(), args).await.ok().and_then(|result| {
            let ids: Vec<_> = result.rows.iter().map(|row| match row.as_slice() {
                [Cell::Text(id)] => Some(id.as_str()),
                _ => None,
            }).collect();
            exact_guild(&ids)
        });
        STATE.with_borrow_mut(|state| state.foreground.confirm(lookup, place(), guild, host::now()));
    }
    let read = STATE.with_borrow_mut(|state| {
        let now = host::now();
        if !state.user_popout && !state.member_list { return None; }
        state.select(place(), now);
        for user in state.activities.expire(now) { state.redraw(Some(user)); }
        let ticket = state.blocked.schedule(now)?;
        state.blocked.request(ticket)
    });
    let Some(read) = read else { return };
    let rows = sql(BLOCKED_SQL.to_owned(), vec![read.scope.account.to_string()]).await.ok();
    let confirmed = rows.as_ref().and_then(|result| decode_rows(read.scope.account, result.rows.iter().map(|row| {
        match row.as_slice() {
            [Cell::Text(kind), Cell::Text(id)] => Some((kind.as_str(), id.as_str())),
            _ => None,
        }
    })));
    STATE.with_borrow_mut(|state| {
        let now = host::now();
        if state.blocked.complete(read, confirmed, now) {
            let blocked = &state.blocked;
            state.activities.retain(|user| blocked.allows(read.scope, user, now));
            state.redraw(None);
        }
    });
}

fn glyph(kind: Category) -> Glyph {
    let (path, color) = match kind {
        Category::Game => ("M6 4h12q2 0 3 4l2 10q0 4-4 2l-4-4H9l-4 4q-4 2-4-2L3 8q1-4 3-4zM7 8v2H5v2h2v2h2v-2h2v-2H9V8zm8 3v2h2v-2zm2-3v2h2V8z", 0xff9aaaff),
        Category::Spotify | Category::Music => ("M8 5l12-3v14a4 3.5 0 1 1-3-3.4V7l-6 1.5V18a4 3.5 0 1 1-3-3.4z", if kind == Category::Spotify { 0xff1ed760 } else { 0xff78d3fc }),
        Category::Twitch | Category::Stream => ("M2 5h14v14H2zm15 5 5-4v12l-5-4z", if kind == Category::Twitch { 0xffb68aff } else { 0xffff697b }),
        Category::Video => ("M5 2l16 10L5 22z", 0xff5ecae2),
        Category::Competition => ("M6 2h12v2h5v2q0 8-7 8l-3 2v3h5v3H6v-3h5v-3l-3-2Q1 14 1 6V4h5zm0 4H3q0 5 4 6zm12 0-1 6q4-1 4-6z", 0xffffc95c),
    };
    let svg = format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill-rule="evenodd" d="{path}"/></svg>"#);
    Glyph { art: GlyphArt::Svg(svg), color: Some(color), uri: None }
}

fn line(value: String, style: TextStyle) -> Component {
    Component::Text(Text { value, style, color: None })
}

fn heading(item: &Activity, index: usize, count: usize) -> Component {
    line(format!("{} / {} · {}", index + 1, count, item.title()), TextStyle::Label)
}

fn details(scope: Scope, user: u64, tag: u32, items: &[&Activity], carousel: bool) -> Result<Page, UiError> {
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    let carousel = if carousel && items.len() > 1 {
        let count = items.len();
        let heading = Node::create(0, &heading(items[0], 0, count))?;
        let subtitle = Node::create(0, &line(items[0].subtitle(), TextStyle::Body))?;
        root.insert(&heading, None);
        root.insert(&subtitle, None);
        let controls = Node::create(0, &Component::Row(Stack { gap: Space::Xs, align: Align::Center, wrap: true }))?;
        let button = |offset, label| Node::create(tag + offset, &Component::Button(Button {
            label, icon: None, style: ButtonStyle::Secondary, active: false, disabled: false,
        }));
        controls.insert(&button(1, "Précédente".into())?, None);
        for i in 0..count {
            controls.insert(&button(3 + i as u32, (i + 1).to_string())?, None);
        }
        controls.insert(&button(2, "Suivante".into())?, None);
        root.insert(&controls, None);
        Some(Carousel { index: 0, count, heading, subtitle })
    } else {
        for item in items {
            root.insert(&Node::create(0, &line(item.title(), TextStyle::Label))?, None);
            let extra = item.subtitle();
            if !extra.is_empty() { root.insert(&Node::create(0, &line(extra, TextStyle::Body))?, None); }
        }
        None
    };
    Ok(Page { user, tag, scope, carousel, _mounted: open_page("Activités en cours", &root)? })
}

struct MidnightcordBetterActivities;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [gateway],
    enabled: false,
    description: "Affiche les activités récentes du serveur actif dans la liste des membres et le menu utilisateur.",
    author: "Midnightcord, port de BetterActivities par D3SOX, Arjix, AutumnVN et thororen",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordBetterActivities {
    async fn init() -> Result<(), String> {
        let decorator = decorate(MEMBERS, Decoration::MemberName.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        let menu = add_menu_action(MENU, MenuTarget::User, &MenuAction {
            row: Choice { label: "Voir les activités".to_owned(), icon: None, danger: false },
            priority: 0, conditional: true, children: Vec::new(),
        }).map_err(|error| error.name().to_owned())?;
        let filter = Filter { channel: None, guild: None, author: None };
        let mut relationships = Vec::new();
        for event in [Event::RelationshipAdd, Event::RelationshipUpdate, Event::RelationshipRemove] {
            relationships.push(subscribe(RELATIONSHIP, event.name(), filter)?);
        }
        STATE.with_borrow_mut(|state| {
            state.decorator = Some(decorator);
            state._menu = Some(menu);
            state._relationships = relationships;
            state.options(Options::load());
        });
        refresh().await;
        host::defer(TICK, 1);
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        STATE.with_borrow_mut(|state| state.options(options));
        refresh().await;
    }

    async fn account_switched(_user: u64) {
        STATE.with_borrow_mut(|state| {
            state.foreground.invalidate();
            state.select(None, host::now());
        });
    }

    // One timer for the current place and all expirations. There is no place-change event.
    async fn deferred(tag: u32, _id: u64) {
        if tag != TICK { return; }
        host::sleep(2_000).await;
        refresh().await;
        host::defer(TICK, 1);
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        STATE.with_borrow_mut(|state| {
            if tag == RELATIONSHIP { state.relationship(payload); }
            else { state.observe(tag, payload, host::now()); }
        });
    }

    fn render(tag: u32, user: u64) -> Option<Rendered> {
        if tag != MEMBERS { return None; }
        STATE.with_borrow(|state| {
            if !state.member_list { return None; }
            let now = host::now();
            let kinds = icons(&state.visible(state.current(now)?, user, now));
            if kinds.is_empty() { return None; }
            let text = kinds.iter().map(|kind| kind.label()).collect::<Vec<_>>().join(", ");
            Some(Rendered {
                pieces: vec![Piece { text, color: None, icons: kinds.into_iter().map(glyph).collect() }],
                tint: None,
            })
        })
    }

    fn menu_action_visible(tag: u32, target: MenuTarget, user: u64) -> bool {
        if tag != MENU || !matches!(target, MenuTarget::User) { return false; }
        STATE.with_borrow_mut(|state| {
            let now = host::now();
            state.offered = state.current(now)
                .filter(|&scope| state.user_popout && !state.visible(scope, user, now).is_empty())
                .map(|scope| (scope, user));
            state.offered.is_some()
        })
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, user: u64) {
        if tag != MENU || child.is_some() || !matches!(target, MenuTarget::User) { return; }
        STATE.with_borrow_mut(|state| {
            let Some((scope, offered)) = state.offered.take() else { return };
            let now = host::now();
            if !state.user_popout || offered != user || state.current(now) != Some(scope) { return; }
            let tag = state.page_tag.max(1);
            let Some(next) = tag.checked_add(PAGE_TAGS) else { return };
            state.page_tag = next;
            state.page = None;
            let items = state.visible(scope, user, now);
            if items.is_empty() { return; }
            match details(scope, user, tag, &items, state.carousel) {
                Ok(page) => state.page = Some(page),
                Err(_) => toast("Impossible d’afficher les activités."),
            }
        });
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: sunbird::plugin::types::Place) {
        STATE.with_borrow_mut(|state| {
            let Some(mut page) = state.page.take() else { return };
            if matches!(event, UiEvent::Dismissed) && page.tag == tag { return; }
            if let Some(view) = page.carousel.as_mut()
                && matches!(event, UiEvent::Press)
                && let Some(index) = carousel_index(page.tag, tag, view.index, view.count)
            {
                let now = host::now();
                if state.current(now) != Some(page.scope) || !state.user_popout { return; }
                let items = state.visible(page.scope, page.user, now);
                if items.len() != view.count { return; }
                if view.heading.update(&heading(items[index], index, view.count)).is_err()
                    || view.subtitle.update(&line(items[index].subtitle(), TextStyle::Body)).is_err()
                { return; }
                view.index = index;
            }
            state.page = Some(page);
        });
    }
}
