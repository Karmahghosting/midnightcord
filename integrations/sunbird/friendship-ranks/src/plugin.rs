/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::friendship::{Friendship, describe};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell as LocalCell, RefCell};
use sunbird::plugin::{
    host::{current_user, now},
    stores::{Cell, sql},
    types::Place,
    ui::{
        Action, Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, MenuAction,
        MenuTarget, Mounted, Node, Space, Stack, Text, TextStyle, UiError,
        add_menu_action, current_place, open_dialog, toast,
    },
};

const QUERY: &str = include_str!("friend-date.sql");
const NOT_AVAILABLE: &str = "Aucune date d’amitié disponible pour cette personne.";

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "showFriendshipRank", title = "Afficher le rang d’amitié", default = true)]
    rank: bool,
    #[setting(key = "showFriendshipDate", title = "Afficher la date d’amitié", default = true)]
    date: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Menu {
    Rank = 1,
    Date = 2,
}

impl Menu {
    fn from_tag(tag: u32) -> Option<Self> {
        match tag {
            1 => Some(Self::Rank),
            2 => Some(Self::Date),
            _ => None,
        }
    }

    fn title(self) -> &'static str {
        match self { Self::Rank => "Rang d’amitié", Self::Date => "Date d’amitié" }
    }

    fn enabled(self) -> bool {
        let options = Options::load();
        match self { Self::Rank => options.rank, Self::Date => options.date }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Scope {
    account: u64,
    channel: Option<u64>,
    guild: Option<u64>,
}

impl Scope {
    fn foreground() -> Option<Self> {
        let account = current_user().filter(|&id| id != 0)?;
        if EXPECTED.get().is_some_and(|expected| expected != account) { return None; }
        let Place { channel, guild, .. } = current_place();
        (current_user() == Some(account)).then_some(Self { account, channel, guild })
    }
}

struct Opened {
    root_tag: u32,
    _dialog: Mounted,
}

thread_local! {
    static ACTIONS: RefCell<Vec<Action>> = const { RefCell::new(Vec::new()) };
    static EXPECTED: LocalCell<Option<u64>> = const { LocalCell::new(None) };
    static GENERATION: LocalCell<u32> = const { LocalCell::new(0) };
    static OFFER: LocalCell<Option<(Scope, u64)>> = const { LocalCell::new(None) };
    static OPENED: RefCell<Option<Opened>> = const { RefCell::new(None) };
}

fn invalidate() -> Option<u32> {
    OPENED.take();
    let next = GENERATION.get().checked_add(1)?;
    GENERATION.set(next);
    Some(next)
}

fn still_current(menu: Menu, scope: Scope, generation: u32) -> bool {
    GENERATION.get() == generation && menu.enabled() && Scope::foreground() == Some(scope)
}

fn text(value: String, style: TextStyle) -> Result<Node, UiError> {
    Node::create(0, &Component::Text(Text { value, style, color: None }))
}

fn show(menu: Menu, friend: Friendship, root_tag: u32) -> Result<Mounted, UiError> {
    let root = Node::create(root_tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    if menu == Menu::Rank {
        root.insert(&text(friend.rank.to_owned(), TextStyle::Label)?, None);
        root.insert(&text(friend.description.to_owned(), TextStyle::Muted)?, None);
    }
    root.insert(&text(friend.date, TextStyle::Body)?, None);
    let dismiss = Node::create(root_tag + 1, &Component::Button(Button {
        label: "Fermer".to_owned(), icon: None, style: ButtonStyle::Secondary, active: false, disabled: false,
    }))?;
    root.insert(&dismiss, None);
    open_dialog(&Dialog { title: menu.title().to_owned(), subtitle: None, size: DialogSize::Small }, &root, None)
}

struct MidnightcordFriendshipRanks;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Affiche depuis le menu utilisateur le rang et la date d’amitié du compte actif.",
    author: "Midnightcord",
    version: "0.1.0",
    settings: Options,
)]
impl Plugin for MidnightcordFriendshipRanks {
    async fn init() -> Result<(), String> {
        let actions = [Menu::Rank, Menu::Date].into_iter().map(|menu| {
            add_menu_action(menu as u32, MenuTarget::User, &MenuAction {
                row: Choice { label: menu.title().to_owned(), icon: None, danger: false },
                priority: 0, conditional: true, children: Vec::new(),
            }).map_err(|error| error.name().to_owned())
        }).collect::<Result<Vec<_>, _>>()?;
        ACTIONS.set(actions);
        Ok(())
    }

    async fn account_switched(account: u64) {
        EXPECTED.set(Some(account));
        OFFER.set(None);
        invalidate();
    }

    async fn setting_changed(_key: OptionsKey, _options: Options) {
        OFFER.set(None);
        invalidate();
    }

    fn menu_action_visible(tag: u32, target: MenuTarget, user: u64) -> bool {
        let Some(menu) = Menu::from_tag(tag) else { return false; };
        if !matches!(target, MenuTarget::User) || !menu.enabled() || user < 10_000_000_000_000_000 {
            return false;
        }
        let offer = Scope::foreground().filter(|scope| scope.account != user).map(|scope| (scope, user));
        OFFER.set(offer);
        offer.is_some()
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, user: u64) {
        let Some(menu) = Menu::from_tag(tag) else { return; };
        if !matches!(target, MenuTarget::User) || child.is_some() || !menu.enabled() { return; }
        let Some((scope, offered)) = OFFER.take() else { return; };
        if user != offered || Scope::foreground() != Some(scope) { return; }
        let Some(generation) = invalidate() else { return; };
        let observed = sql(QUERY.to_owned(), vec![scope.account.to_string(), user.to_string()]).await;
        if !still_current(menu, scope, generation) { return; }
        let Ok(observed) = observed else { return toast("Impossible de lire la date d’amitié."); };
        let [row] = observed.rows.as_slice() else { return toast(NOT_AVAILABLE); };
        let [Cell::Text(since)] = row.as_slice() else { return toast(NOT_AVAILABLE); };
        let Some(friendship) = describe(since, now()) else { return toast(NOT_AVAILABLE); };
        let Some(root_tag) = generation.checked_mul(2).filter(|tag| *tag < u32::MAX) else { return; };
        match show(menu, friendship, root_tag) {
            Ok(dialog) if still_current(menu, scope, generation) => OPENED.set(Some(Opened { root_tag, _dialog: dialog })),
            Ok(_) => {}
            Err(_) => toast("Impossible d’ouvrir les informations d’amitié."),
        }
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        let close = OPENED.with_borrow(|opened| opened.as_ref().is_some_and(|opened| {
            (opened.root_tag == tag && matches!(&event, Event::Dismissed))
                || (opened.root_tag + 1 == tag && matches!(&event, Event::Press))
        }));
        if close { OPENED.take(); }
    }
}
