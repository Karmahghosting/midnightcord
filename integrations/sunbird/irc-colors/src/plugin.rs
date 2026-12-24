/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use std::collections::BTreeSet;

use color::{Context, MIN_ID, tint};
use rendered_message_cache::{Cache, Scope, fill};
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{defer, foreground_user},
    stores::Cell,
    ui::{Piece, Rendered, current_place, decorate},
};
use sunbird_sdk::{Decoration, Event};

const CHAT: u32 = 1;
const MEMBERS: u32 = 2;
const READ: u32 = 3;
const ROLE: u32 = 4;
const MEMBER: u32 = 5;
const READ_MEMBERS: u32 = 6;
// Desktop orders accessories by ascending priority and uses the last tint.
// CustomUserColors uses priority zero, so a manual color wins.
const PRIORITY: i32 = -1000;
const SIMPLE: &str = concat!(
    include_str!("../../rendered-message-scope.sql"), include_str!("cache.sql"),
    " SELECT id, author, CASE WHEN guild = '' THEN 0 ELSE 1 END FROM visible;"
);
const ROLES: &str = concat!(
    include_str!("../../rendered-message-scope.sql"), include_str!("cache.sql"), include_str!("roles.sql")
);
const MEMBER_ROLES: &str = concat!(
    include_str!("../../rendered-message-scope.sql"), include_str!("members.sql"), include_str!("roles.sql")
);

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "lightness", title = "Luminosité des couleurs IRC (%)",
        description = "Entre 0 et 100. Les couleurs s’appliquent au nom et au texte du message.",
        default = 70.0
    )]
    lightness: f64,
    #[setting(
        key = "applyColorOnlyToUsersWithoutColor", title = "Conserver les couleurs des rôles",
        description = "Dans un serveur, attribue une couleur uniquement si l’absence de rôle coloré est vérifiée.",
        default = true
    )]
    preserve: bool,
    #[setting(key = "applyColorOnlyInDms", title = "Limiter les couleurs aux messages privés", default = false)]
    private_only: bool,
    #[setting(
        key = "memberListColors", title = "Ajouter une pastille colorée dans la liste des membres",
        description = "Le nom garde sa couleur. Les pastilles sont désactivées en mode messages privés uniquement.",
        default = true
    )]
    dots: bool,
}

#[derive(Clone, Copy)]
struct Author {
    id: u64,
    context: Context,
}

thread_local! {
    static CACHE: RefCell<Cache<Author>> = RefCell::default();
    static DOTS: RefCell<Cache<Author>> = RefCell::default();
    static ROLES_CHANGED: RefCell<Vec<Subscription>> = const { RefCell::new(Vec::new()) };
    static AUTHORS: RefCell<BTreeSet<u64>> = const { RefCell::new(BTreeSet::new()) };
}

fn snowflake(value: &str) -> Option<u64> {
    let n: u64 = value.parse().ok()?;
    (n >= MIN_ID && n.to_string() == value).then_some(n)
}

fn decode(row: &[Cell]) -> Option<(u64, Option<Author>)> {
    let [Cell::Text(message), Cell::Text(user), Cell::Integer(kind)] = row else { return None };
    let context = match kind {
        0 => Context::Private,
        1 => Context::Server,
        2 => Context::NoRoleColor,
        _ => return None,
    };
    Some((snowflake(message)?, snowflake(user).map(|id| Author { id, context })))
}

fn refresh() {
    AUTHORS.with_borrow_mut(BTreeSet::clear);
    CACHE.with_borrow_mut(|cache| cache.refresh(true));
    DOTS.with_borrow_mut(|cache| cache.refresh(true));
}

fn track(user: u64) {
    AUTHORS.with_borrow_mut(|seen| {
        if seen.len() < 256 { seen.insert(user); }
    });
}

struct MidnightcordIrcColors;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    settings: Options,
    description: "Attribue à chaque auteur une couleur IRC stable dans les messages, avec un contraste renforcé en privé.",
    author: "Midnightcord, port de IrcColors par Grzesiek11 et jamesbt365",
    version: "0.1.0",
)]
impl Plugin for MidnightcordIrcColors {
    async fn init() -> Result<(), String> {
        let chat = decorate(CHAT, Decoration::MessageContent.name(), PRIORITY)
            .map_err(|error| error.name().to_owned())?;
        let dots = decorate(MEMBERS, Decoration::MemberName.name(), PRIORITY)
            .map_err(|error| error.name().to_owned())?;
        CACHE.with_borrow_mut(|cache| cache.decoration = Some(chat));
        DOTS.with_borrow_mut(|cache| cache.decoration = Some(dots));
        let all = Filter { channel: None, guild: None, author: None };
        let mut events = Vec::new();
        events.extend(subscribe(MEMBER, Event::GuildMemberUpdate.name(), all).ok());
        for name in ["GUILD_ROLE_UPDATE", "GUILD_ROLE_DELETE", "GUILD_ROLE_CREATE"] {
            events.extend(subscribe(ROLE, name, all).ok());
        }
        ROLES_CHANGED.set(events);
        Ok(())
    }

    async fn account_switched(_user: u64) {
        refresh();
    }

    async fn setting_changed(_key: OptionsKey, _options: Options) {
        refresh();
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        let Some(guild) = payload.guild() else { return };
        if current_place().guild != Some(guild) { return; }
        let options = Options::load();
        if options.private_only || !options.preserve { return; }
        if tag == MEMBER {
            let user = payload.json().get("user").and_then(|u| u.get("id")).and_then(|id| id.unsigned());
            if !AUTHORS.with_borrow(|seen| seen.len() >= 256 || user.is_some_and(|id| seen.contains(&id))) {
                return;
            }
        }
        refresh();
    }

    fn render(tag: u32, id: u64) -> Option<Rendered> {
        if id < MIN_ID { return None; }
        let options = Options::load();
        if tag == MEMBERS {
            // The member-name slot only appends a piece. Never replace the
            // native role color or assume this user-only callback belongs to a DM.
            if !options.dots || options.private_only { return None; }
            let context = if options.preserve {
                let scope = Scope::foreground().filter(|s| foreground_user() == Some(s.account))?;
                if current_place().guild.is_none() { return None; }
                track(id);
                let (author, ticket) = DOTS.with_borrow_mut(|cache| cache.lookup(scope, id));
                if let Some(ticket) = ticket { defer(READ_MEMBERS, ticket); }
                author.filter(|member| member.id == id)?.context
            } else { Context::Server };
            let color = tint(id, id, context, options.lightness, false, options.preserve)?;
            return Some(Rendered {
                pieces: vec![Piece { text: "●".to_owned(), color: Some(color), icons: Vec::new() }],
                tint: None,
            });
        }
        if tag != CHAT { return None; }
        let scope = Scope::foreground().filter(|s| foreground_user() == Some(s.account))?;
        let (author, ticket) = CACHE.with_borrow_mut(|cache| cache.lookup(scope, id));
        if let Some(ticket) = ticket { defer(READ, ticket); }
        let author = author?;
        if options.preserve && !options.private_only && author.context != Context::Private {
            track(author.id);
        }
        let color = tint(scope.account, author.id, author.context, options.lightness, options.private_only, options.preserve)?;
        Some(Rendered { pieces: Vec::new(), tint: Some(color) })
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag == READ_MEMBERS {
            return fill(&DOTS, tag, ticket, MEMBER_ROLES, decode).await;
        }
        if tag != READ { return; }
        let options = Options::load();
        let query = if options.preserve && !options.private_only { ROLES } else { SIMPLE };
        fill(&CACHE, tag, ticket, query, decode).await;
    }
}
