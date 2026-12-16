/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell as Counter, RefCell};
use std::collections::BTreeMap;

use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, now, sleep},
    json::{Kind as JsonKind, Value as JsonValue},
    settings::{Choice as SettingChoice, Kind, Select, Spec, Value, define, get},
    stores::{Cell, sql},
    types::Place,
    ui::{
        Action, Align, Choice, Component, Dialog, DialogSize, MessageAction, Mounted, Node, Piece,
        Rendered, Space, Stack, Text, TextStyle, UiError, add_message_action, current_place, decorate,
        open_dialog, toast,
    },
};
use sunbird_sdk::{Decoration, Event};

use crate::{
    deadline::{CountdownClock, Deadline},
    message_menu_scope::Selection,
    rendered_message_cache::{Cache, Scope, fill},
};

const BADGE: u32 = 1;
const MENU: u32 = 2;
const READ: u32 = 3;
const WATCH: u32 = 4;
const MEMBER_UPDATE: u32 = 5;
const COUNTDOWN_TICK: u32 = 6;
const SETTING: &str = "displayStyle";
const INLINE: &str = "ssalggnikool";
const MENU_ONLY: &str = "tooltip";
const TITLE: &str = "Durée du timeout";
const MIN_ID: u64 = 10_000_000_000_000_000;
const MAX_BADGES: usize = 256;
const SQL: &str = concat!(include_str!("../../rendered-message-scope.sql"), include_str!("timeout.sql"));

#[derive(Clone, Copy)]
struct Observation {
    guild: u64,
    author: u64,
    deadline: Option<Deadline>,
}

#[derive(Clone, Copy)]
struct Countdown {
    tag: u32,
    selection: Selection,
    author: u64,
    deadline: Deadline,
    clock: CountdownClock,
}

struct CountdownDialog {
    countdown: Countdown,
    remaining: Node,
    _mount: Mounted,
}

#[derive(Default)]
struct Visible {
    scope: Option<Scope>,
    guild: Option<u64>,
    revision: u64,
    watching: bool,
    deadlines: BTreeMap<u64, u64>,
}

thread_local! {
    static CACHE: RefCell<Cache<Observation>> = RefCell::default();
    static VISIBLE: RefCell<Visible> = RefCell::default();
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
    static MEMBERS: RefCell<Option<Subscription>> = const { RefCell::new(None) };
    static MENU_REVISION: Counter<u64> = const { Counter::new(0) };
    static NEXT_COUNTDOWN: Counter<u32> = const { Counter::new(16) };
    static COUNTDOWN: RefCell<Option<CountdownDialog>> = const { RefCell::new(None) };
}

fn snowflake(text: &str) -> Option<u64> {
    if text.starts_with('0') || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok().filter(|&value| value >= MIN_ID)
}

fn decode(row: &[Cell]) -> Option<(u64, Option<Observation>)> {
    let [Cell::Text(id), Cell::Text(guild), Cell::Text(author), Cell::Text(deadline)] = row else { return None; };
    Some((snowflake(id)?, Some(Observation {
        guild: snowflake(guild)?,
        author: snowflake(author)?,
        deadline: Deadline::parse(deadline),
    })))
}

fn menu_only() -> bool {
    matches!(get(SETTING), Value::Text(value) if value == MENU_ONLY)
}

impl Visible {
    fn reset(&mut self, scope: Option<Scope>) {
        *self = Self { scope, revision: self.revision.wrapping_add(1), ..Self::default() };
    }

    fn observe(&mut self, scope: Scope, id: u64, guild: u64, end: Option<u64>) -> (bool, Option<u64>) {
        if self.scope != Some(scope) { self.reset(Some(scope)); }
        self.guild = Some(guild);
        let Some(end) = end else { return (false, None); };
        // Never paint a badge we cannot later remove on expiry.
        if self.deadlines.len() == MAX_BADGES && !self.deadlines.contains_key(&id) { return (false, None); }
        self.deadlines.insert(id, end);
        if self.watching { return (true, None); }
        self.watching = true;
        (true, Some(self.revision))
    }
}

fn lookup(scope: Scope, id: u64) -> Option<Observation> {
    let (result, ticket) = CACHE.with_borrow_mut(|cache| cache.lookup(scope, id));
    if let Some(ticket) = ticket { defer(READ, ticket); }
    result
}

fn invalidate_readers() {
    MENU_REVISION.set(MENU_REVISION.get().wrapping_add(1));
    COUNTDOWN.take();
    VISIBLE.with_borrow_mut(|visible| visible.reset(None));
    CACHE.with_borrow_mut(|cache| cache.refresh(true));
}

async fn watch_expiry(ticket: u64) {
    let Some((scope, next_end)) = VISIBLE.with_borrow(|visible| {
        if ticket != visible.revision { return None; }
        Some((visible.scope?, *visible.deadlines.values().min()?))
    }) else { return; };
    if Scope::foreground() == Some(scope) {
        sleep(next_end.saturating_sub(now()).clamp(20, 2_000) as u32).await;
    }
    let active = Scope::foreground() == Some(scope);
    let at = now();
    let (expired, continue_watching) = VISIBLE.with_borrow_mut(|visible| {
        if visible.revision != ticket { return (Vec::new(), false); }
        if !active {
            let expired = visible.deadlines.keys().copied().collect();
            visible.reset(None);
            return (expired, false);
        }
        let mut expired = Vec::new();
        visible.deadlines.retain(|&id, end| {
            if *end > at { return true; }
            expired.push(id);
            false
        });
        visible.watching = !visible.deadlines.is_empty();
        (expired, visible.watching)
    });
    CACHE.with_borrow(|cache| {
        if let Some(decoration) = cache.decoration.as_ref() {
            for id in expired { decoration.invalidate(Some(id)); }
        }
    });
    if continue_watching { defer(WATCH, ticket); }
}

fn selected(message: &Message) -> Option<(Selection, u64)> {
    let place = current_place();
    let selection = Selection::new(
        current_user(), place.channel, place.guild, message.channel(), message.guild(), message.id(),
    )?;
    if message.flags().intersects(
        MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
            | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HAS_SNAPSHOT
            | MessageFlags::HIDDEN_SUSPENDED_USER | MessageFlags::IS_VOICE_MESSAGE
            | MessageFlags::IS_COMPONENTS_V2,
    ) {
        return None;
    }
    let author = message.author()?;
    let id = author.id().filter(|&id| id >= MIN_ID)?;
    if author.bot() || selection.message < MIN_ID { return None; }
    let json = message.json();
    if json.kind() != JsonKind::Object
        || json.get("type").is_some_and(|kind| !matches!(kind.integer(), Some(0 | 19)))
        || ["deleted", "hidden", "redacted", "unavailable", "ephemeral"].into_iter().any(|key| {
            json.get(key).is_some_and(|value| value.kind() != JsonKind::Null && value.boolean() != Some(false))
        })
        || ["deleted_at", "webhook_id"].into_iter().any(|key| {
            json.get(key).is_some_and(|value| value.kind() != JsonKind::Null)
        })
    {
        return None;
    }
    (current_user() == Some(selection.account)).then_some((selection, id))
}

async fn read_selection(selection: Selection, author: u64) -> Option<Observation> {
    let result = sql(SQL.to_owned(), vec![
        selection.account.to_string(), selection.channel.to_string(),
        selection.guild.map(|guild| guild.to_string()).unwrap_or_default(),
        format!(r#"["{}"]"#, selection.message),
    ]).await.ok()?;
    let [row] = result.rows.as_slice() else { return None; };
    let (id, observation) = decode(row)?;
    let observation = observation?;
    if id != selection.message || observation.author != author
        || selection.guild.is_some_and(|guild| guild != observation.guild) {
        return None;
    }
    Some(observation)
}

fn menu_choice(label: &str) -> Choice {
    Choice { label: label.to_owned(), icon: None, danger: false }
}

fn foreground_matches(selection: Selection) -> bool {
    if current_user() != Some(selection.account) { return false; }
    let place = current_place();
    current_user() == Some(selection.account) && place.channel == Some(selection.channel)
        && place.guild.is_none_or(|guild| Some(guild) == selection.guild)
}

fn countdown_current(countdown: Countdown) -> bool {
    COUNTDOWN.with_borrow(|slot| slot.as_ref().is_some_and(|dialog| dialog.countdown.tag == countdown.tag))
        && foreground_matches(countdown.selection)
}

fn close_countdown(tag: u32) {
    if COUNTDOWN.with_borrow(|slot| slot.as_ref().is_some_and(|dialog| dialog.countdown.tag == tag)) {
        COUNTDOWN.take();
    }
}

fn dialog_text(value: String, style: TextStyle) -> Component {
    Component::Text(Text { value, style, color: None })
}

fn mount_countdown(countdown: Countdown) -> Result<CountdownDialog, UiError> {
    let tag = countdown.tag;
    let remaining = countdown.deadline.remaining(countdown.clock.seen_at).ok_or(UiError::Refused)?;
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    let remaining = Node::create(tag, &dialog_text(format!("Temps restant · {remaining}"), TextStyle::Heading))?;
    root.insert(&remaining, None);
    root.insert(&Node::create(tag, &dialog_text(
        format!("Fin enregistrée le {}.", countdown.deadline.date()), TextStyle::Body,
    ))?, None);
    let mounted = open_dialog(&Dialog { title: TITLE.to_owned(), subtitle: None, size: DialogSize::Small }, &root, None)?;
    Ok(CountdownDialog { countdown, remaining, _mount: mounted })
}

async fn watch_countdown(tag: u32) {
    let Some(mut countdown) = COUNTDOWN.with_borrow(|slot| {
        slot.as_ref().filter(|dialog| dialog.countdown.tag == tag).map(|dialog| dialog.countdown)
    }) else { return; };
    if !countdown_current(countdown) { return close_countdown(tag); }
    let before_sleep = now();
    let Some(delay) = countdown.clock.sleep_for(before_sleep) else { return close_countdown(tag); };
    sleep(delay).await;
    let at = now();
    let previous = countdown.deadline.seconds_left(countdown.clock.seen_at);
    if !countdown_current(countdown) || at < before_sleep || countdown.clock.observe(at, false).is_none() {
        return close_countdown(tag);
    }
    if countdown.clock.needs_proof() {
        let fresh = read_selection(countdown.selection, countdown.author).await;
        if !countdown_current(countdown)
            || !fresh.and_then(|row| row.deadline).is_some_and(|end| end.millis == countdown.deadline.millis)
            || countdown.clock.observe(now(), true).is_none()
        {
            return close_countdown(tag);
        }
    }
    let seconds = countdown.deadline.seconds_left(countdown.clock.seen_at);
    let updated = COUNTDOWN.with_borrow_mut(|slot| {
        let Some(dialog) = slot.as_mut().filter(|dialog| dialog.countdown.tag == tag) else { return false; };
        if seconds != previous {
            let Some(text) = countdown.deadline.remaining(countdown.clock.seen_at) else { return false; };
            if dialog.remaining.update(&dialog_text(format!("Temps restant · {text}"), TextStyle::Heading)).is_err() {
                return false;
            }
        }
        dialog.countdown.clock = countdown.clock;
        true
    });
    if updated { defer(COUNTDOWN_TICK, u64::from(tag)); }
    else { close_countdown(tag); }
}

fn updated_member(json: &JsonValue) -> Option<u64> {
    let parse = |value: JsonValue| {
        if value.kind() != JsonKind::Text { return None; }
        snowflake(&value.text()?)
    };
    let direct = json.get("user_id").map(&parse);
    let nested = json.get("user").map(|user| user.get("id").and_then(parse));
    match (direct, nested) {
        (Some(id), None) | (None, Some(id)) => id,
        (Some(left), Some(right)) if left == right => left,
        _ => None,
    }
}

struct MidnightcordShowTimeoutDuration;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Affiche la fin du timeout d’un membre depuis le cache du salon ouvert.",
    author: "Midnightcord, port de ShowTimeoutDuration par Ven et Sqaaakoi",
    version: "0.1.0",
)]
impl Plugin for MidnightcordShowTimeoutDuration {
    async fn init() -> Result<(), String> {
        define(&[Spec {
            key: SETTING.to_owned(), title: "Affichage de la durée du timeout".to_owned(), description: None,
            kind: Kind::Select(Select {
                default: INLINE.to_owned(),
                options: [(INLINE, "Dans l’en-tête du message"), (MENU_ONLY, "Dans le menu du message")]
                    .map(|(value, label)| SettingChoice { value: value.to_owned(), label: label.to_owned() }).to_vec(),
            }),
        }]);
        let decoration = decorate(BADGE, Decoration::MessageHeader.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        let menu = add_message_action(MENU, &MessageAction {
            row: menu_choice("Afficher la durée du timeout"), priority: 0, conditional: true, children: Vec::new(),
        }).map_err(|error| error.name().to_owned())?;
        let members = subscribe(MEMBER_UPDATE, Event::GuildMemberUpdate.name(), Filter {
            channel: None, guild: None, author: None,
        })?;
        CACHE.with_borrow_mut(|cache| cache.decoration = Some(decoration));
        ACTION.set(Some(menu));
        MEMBERS.set(Some(members));
        Ok(())
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if tag != BADGE || id < MIN_ID { return None; }
        let scope = Scope::foreground()?;
        let observation = lookup(scope, id)?;
        let deadline = observation.deadline.filter(|end| !menu_only() && end.millis > now());
        let (tracked, ticket) = VISIBLE.with_borrow_mut(|visible| {
            visible.observe(scope, id, observation.guild, deadline.map(|end| end.millis))
        });
        if let Some(ticket) = ticket { defer(WATCH, ticket); }
        if !tracked { return None; }
        let deadline = deadline?;
        Some(Rendered { pieces: vec![Piece {
            text: format!("Fin du timeout · {}", deadline.date()), color: None, icons: Vec::new(),
        }], tint: None })
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        if tag != MENU { return false; }
        let Some((selection, author)) = selected(message) else { return false; };
        let Some(scope) = Scope::foreground() else { return false; };
        match lookup(scope, selection.message) {
            Some(info) => info.author == author
                && selection.guild.is_none_or(|guild| guild == info.guild)
                && info.deadline.is_some_and(|end| end.millis > now()),
            None => menu_only() && selection.guild.is_some(),
        }
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != MENU || child.is_some() { return; }
        let Some((selection, author)) = selected(message) else { return; };
        COUNTDOWN.take();
        let revision = MENU_REVISION.get().wrapping_add(1);
        MENU_REVISION.set(revision);
        let result = read_selection(selection, author).await;
        let selection = Selection { guild: result.map(|row| row.guild).or(selection.guild), ..selection };
        if MENU_REVISION.get() != revision || !foreground_matches(selection) { return; }
        let at = now();
        let verified = result.and_then(|row| row.deadline).and_then(|deadline| {
            CountdownClock::new(deadline, at).map(|clock| (deadline, clock))
        });
        let Some((deadline, clock)) = verified else {
            return toast("Aucun timeout actif confirmé dans le cache Discord pour ce message.");
        };
        let tag = NEXT_COUNTDOWN.get();
        let Some(next) = tag.checked_add(1) else { return; };
        NEXT_COUNTDOWN.set(next);
        let countdown = Countdown { tag, selection, author, deadline, clock };
        match mount_countdown(countdown) {
            Ok(dialog) if MENU_REVISION.get() == revision && foreground_matches(selection) && clock.sleep_for(now()).is_some() => {
                COUNTDOWN.set(Some(dialog));
                defer(COUNTDOWN_TICK, u64::from(tag));
            }
            Ok(_) => {}
            Err(_) => toast("Impossible d’afficher la durée du timeout."),
        }
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        if tag != MEMBER_UPDATE || payload.event() != Event::GuildMemberUpdate.name() { return; }
        let json = payload.json();
        let Some(guild) = json.get("guild_id").and_then(|value| snowflake(&value.text()?)) else { return; };
        let Some(value) = json.get("communication_disabled_until") else { return; };
        let member = updated_member(&json);
        let deadline = value.text().and_then(|text| Deadline::parse(&text));
        if COUNTDOWN.with_borrow(|slot| {
            slot.as_ref().is_some_and(|dialog| {
                let countdown = dialog.countdown;
                countdown.selection.guild == Some(guild) && countdown.deadline.revoked_for(countdown.author, member, deadline)
            })
        }) {
            COUNTDOWN.take();
        }
        let place = current_place();
        let scope = Scope::foreground();
        let visible_guild = || VISIBLE.with_borrow(|visible| {
            (visible.scope == scope).then_some(visible.guild).flatten()
        });
        let active_guild = place.guild.or_else(visible_guild);
        if active_guild.is_none_or(|active| active == guild) {
            MENU_REVISION.set(MENU_REVISION.get().wrapping_add(1));
        }
        if active_guild != Some(guild) { return; }
        VISIBLE.with_borrow_mut(|visible| {
            visible.reset(scope);
            visible.guild = Some(guild);
        });
        CACHE.with_borrow_mut(|cache| cache.refresh(true));
    }

    async fn setting_changed(key: String, _value: Value) {
        if key == SETTING { invalidate_readers(); }
    }

    async fn account_switched(_user: u64) {
        invalidate_readers();
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        if matches!(event, UiEvent::Dismissed) { close_countdown(tag); }
    }

    async fn deferred(tag: u32, ticket: u64) {
        match tag {
            READ => fill(&CACHE, tag, ticket, SQL, decode).await,
            WATCH => watch_expiry(ticket).await,
            COUNTDOWN_TICK => {
                if let Ok(tag) = u32::try_from(ticket) { watch_countdown(tag).await; }
            }
            _ => {}
        }
    }
}
