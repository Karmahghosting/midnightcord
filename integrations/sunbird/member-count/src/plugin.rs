/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use sunbird::plugin::{
    discord::get,
    host::{current_user, defer, now, sleep},
    ui::{Decorator, Piece, Rendered, decorate},
};
use sunbird_sdk::Decoration;

use crate::counts::{Cache, Counts};

const TOOLTIP: u32 = 1;
const REFRESH: u32 = 2;
const HOVER_DELAY: u32 = 400;
const COOLDOWN: u64 = 60_000;
const MIN_GUILD_ID: u64 = 10_000_000_000_000_000;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "memberCountToolTip",
        title = "Membres et présence dans l’infobulle serveur",
        default = true
    )]
    tooltip: bool,
}

#[derive(Default)]
struct Tooltip {
    owner: Option<u64>,
    generation: u64,
    registration: Option<Decorator>,
    cache: Cache,
    queued: Option<u64>,
    requesting: Option<u64>,
    draining: bool,
    retry_at: u64,
}

impl Tooltip {
    fn reset(&mut self, owner: Option<u64>) {
        self.owner = owner;
        self.generation = self.generation.wrapping_add(1);
        self.cache = Cache::default();
        self.queued = None;
        self.requesting = None;
        self.draining = false;
        self.retry_at = 0;
    }

    fn invalidate(&self, guild: Option<u64>) {
        if let Some(registration) = &self.registration { registration.invalidate(guild); }
    }

    fn valid(&self, generation: u64, owner: u64) -> bool {
        self.generation == generation && self.owner == Some(owner) && self.registration.is_some()
    }

    fn observe(&mut self, owner: u64, guild: u64, at: u64) -> (Option<Counts>, Option<u64>) {
        if self.owner != Some(owner) { self.reset(Some(owner)); }
        let cached = self.cache.get(guild, at);
        self.queued = (cached.is_none() && self.requesting != Some(guild) && at >= self.retry_at).then_some(guild);
        let schedule = self.queued.is_some() && !self.draining;
        self.draining |= schedule;
        (cached.flatten(), schedule.then_some(self.generation))
    }
}

thread_local! {
    static TOOLTIP_STATE: RefCell<Tooltip> = RefCell::default();
}

fn owner() -> Option<u64> {
    current_user().filter(|&id| id != 0)
}

fn still_owner(generation: u64, expected: u64) -> bool {
    let active = owner();
    if active == Some(expected) { return true; }
    TOOLTIP_STATE.with_borrow_mut(|state| {
        if state.valid(generation, expected) {
            state.reset(active);
            state.invalidate(None);
        }
    });
    false
}

fn enable(enabled: bool) -> Result<(), String> {
    let previous = TOOLTIP_STATE.with_borrow_mut(|state| {
        state.reset(None);
        state.registration.take()
    });
    drop(previous);
    if enabled {
        let tooltip = decorate(TOOLTIP, Decoration::ServerTooltip.name(), 0)
            .map_err(|error| error.name().to_owned())?;
        TOOLTIP_STATE.with_borrow_mut(|state| state.registration = Some(tooltip));
    }
    Ok(())
}

async fn refresh(generation: u64) {
    let Some(owner_id) = TOOLTIP_STATE.with_borrow(|state| {
        state.owner.filter(|&owner| state.valid(generation, owner))
    }) else { return; };
    loop {
        if !still_owner(generation, owner_id) { return; }
        let guild = TOOLTIP_STATE.with_borrow_mut(|state| {
            if !state.valid(generation, owner_id) { return None; }
            if state.queued.is_none() { state.draining = false; }
            state.queued
        });
        let Some(guild) = guild else { return; };
        sleep(HOVER_DELAY).await;
        if !still_owner(generation, owner_id) { return; }

        let begin = TOOLTIP_STATE.with_borrow_mut(|state| {
            if !state.valid(generation, owner_id) || state.queued != Some(guild) { return false; }
            state.queued = None;
            if now() < state.retry_at { return false; }
            state.requesting = Some(guild);
            true
        });
        if !begin { continue; }
        let response = get(format!("/guilds/{guild}?with_counts=true")).await.ok();
        if !still_owner(generation, owner_id) { return; }
        let counts = response.as_ref().filter(|response| response.status == 200)
            .and_then(|response| Counts::read(&response.body, guild));
        TOOLTIP_STATE.with_borrow_mut(|state| {
            if !state.valid(generation, owner_id) { return; }
            state.requesting = None;
            let at = now();
            if response.as_ref().is_some_and(|response| response.status == 429) {
                state.queued = None;
                state.retry_at = at.saturating_add(COOLDOWN);
                return;
            }
            if let Some(evicted) = state.cache.put(guild, at, counts) { state.invalidate(Some(evicted)); }
            if counts.is_some() { state.invalidate(Some(guild)); }
        });
    }
}

struct MidnightcordMemberCount;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [discord_read],
    settings: Options,
    enabled: false,
    description: "Affiche les nombres approximatifs de membres et de personnes en ligne dans l’infobulle du serveur.",
    author: "Midnightcord, port de MemberCount",
    version: "0.1.0",
)]
impl Plugin for MidnightcordMemberCount {
    async fn init() -> Result<(), String> {
        enable(Options::load().tooltip)
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if enable(options.tooltip).is_err() {
            sunbird::plugin::ui::toast("Le compteur de membres est indisponible sur ce client.");
        }
    }

    fn render(tag: u32, guild: u64) -> Option<Rendered> {
        if tag != TOOLTIP || guild < MIN_GUILD_ID { return None; }
        let owner_id = owner()?;
        let timestamp = now();
        let (counts, generation) = TOOLTIP_STATE.try_with(|slot| {
            let mut state = slot.try_borrow_mut().ok()?;
            state.registration.as_ref()?;
            Some(state.observe(owner_id, guild, timestamp))
        }).ok().flatten()?;
        if let Some(generation) = generation { defer(REFRESH, generation); }
        let counts = counts?;
        (owner() == Some(owner_id)).then(|| Rendered {
            pieces: vec![Piece { text: counts.title(), color: None, icons: Vec::new() }],
            tint: None,
        })
    }

    async fn deferred(tag: u32, generation: u64) {
        if tag == REFRESH { refresh(generation).await; }
    }

    async fn account_switched(account: u64) {
        TOOLTIP_STATE.with_borrow_mut(|state| {
            state.reset(Some(account));
            state.invalidate(None);
        });
    }
}
