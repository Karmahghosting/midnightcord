/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use crate::catalog::{ICONS, filter, visible_name};
use exports::sunbird::plugin::ui_handler::Event;
use sunbird::plugin::{
    settings::{Kind, Spec, define},
    types::{Icon, Place},
    ui::{
        Align, Button, ButtonStyle, Component, Dialog, DialogSize, Input, InputStyle, Mounted,
        Node, Scroll, Space, Stack, Text, TextStyle, UiError, copy, open_dialog, toast,
    },
};

const OPEN_KEY: &str = "openIconViewer";
const TITLE: &str = "Catalogue d’icônes";
const SEARCH: u32 = 1;
const FIRST_ROW: u32 = 2;
const VIEW_SIZE: u32 = 32;
const _: () = assert!(ICONS.len() <= (VIEW_SIZE - FIRST_ROW) as usize);

thread_local! {
    static LAST_TAG: Cell<u32> = const { Cell::new(0) };
    static OPEN: RefCell<Option<Catalogue>> = const { RefCell::new(None) };
}

struct Catalogue {
    _mounted: Mounted,
    tag: u32,
    list: Node,
    shown: Vec<usize>,
    rows: Vec<Node>,
}

impl Catalogue {
    fn open(tag: u32) -> Result<Self, UiError> {
        let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
        let search = Node::create(tag + SEARCH, &Component::Input(Input {
            initial: String::new(), placeholder: "Rechercher une icône".to_owned(),
            style: InputStyle::Search, multiline: false,
        }))?;
        let list = Node::create(tag, &Component::Scroll(Scroll { max_height: Some(360), columns: 1 }))?;
        let hint = Node::create(tag, &Component::Text(Text {
            value: "Sélectionne une icône pour copier son nom Mana.".to_owned(),
            style: TextStyle::Muted, color: None,
        }))?;
        root.insert(&search, None);
        root.insert(&hint, None);
        root.insert(&list, None);
        let shown = filter("");
        let rows = create_rows(tag, &shown)?;
        for row in &rows {
            list.insert(row, None);
        }
        let mounted = open_dialog(&Dialog {
            title: TITLE.to_owned(), subtitle: None, size: DialogSize::Medium,
        }, &root, None)?;
        Ok(Self { _mounted: mounted, tag, list, shown, rows })
    }

    fn search(&mut self, query: &str) -> Result<(), UiError> {
        let matches = filter(query);
        if matches == self.shown {
            return Ok(());
        }
        let rows = create_rows(self.tag, &matches)?;
        for row in self.rows.drain(..) {
            self.list.remove(&row);
        }
        for row in &rows {
            self.list.insert(row, None);
        }
        self.shown = matches;
        self.rows = rows;
        Ok(())
    }
}

fn create_rows(tag: u32, matches: &[usize]) -> Result<Vec<Node>, UiError> {
    if matches.is_empty() {
        return Node::create(tag, &Component::Text(Text {
            value: "Aucune icône trouvée.".to_owned(), style: TextStyle::Muted, color: None,
        })).map(|empty| vec![empty]);
    }
    matches
        .iter()
        .map(|&index| {
            let name = ICONS[index].name;
            let index = u32::try_from(index).map_err(|_| UiError::Invalid)?;
            let row = Node::create(tag, &Component::Row(Stack {
                gap: Space::Sm,
                align: Align::Center,
                wrap: false,
            }))?;
            // Desktop renders standalone icons in native pages but ignores a page button's icon.
            let icon = Node::create(tag, &Component::Icon(Icon::Mana(name.to_owned())))?;
            let button = Node::create(tag + FIRST_ROW + index, &Component::Button(Button {
                label: name.to_owned(),
                icon: None,
                style: ButtonStyle::Ghost,
                active: false,
                disabled: false,
            }))?;
            row.insert(&icon, None);
            row.insert(&button, None);
            Ok(row)
        })
        .collect()
}

struct MidnightcordIconViewer;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [],
    description: "Parcourt une sélection d’icônes natives et copie leurs noms Mana.",
    author: "Midnightcord, port d’IconViewer",
    version: "0.1.0",
    enabled: false,
)]
impl Plugin for MidnightcordIconViewer {
    async fn init() -> Result<(), String> {
        define(&[Spec {
            key: OPEN_KEY.to_owned(), title: "Ouvrir le catalogue d’icônes".to_owned(),
            description: None, kind: Kind::Button(Some(Icon::Mana("MagnifyingGlass".to_owned()))),
        }]);
        Ok(())
    }

    async fn setting_pressed(key: String) {
        if key != OPEN_KEY || OPEN.with_borrow(Option::is_some) {
            return;
        }
        let Some(tag) = LAST_TAG.get().checked_add(VIEW_SIZE) else { return };
        if tag.checked_add(VIEW_SIZE - 1).is_none() {
            return;
        }
        LAST_TAG.set(tag);
        match Catalogue::open(tag) {
            Ok(view) => OPEN.set(Some(view)),
            Err(_) => toast("Impossible d’ouvrir le catalogue d’icônes."),
        }
    }

    async fn account_switched(_user: u64) {
        OPEN.replace(None);
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        let mut copied = None;
        let mut failed = false;
        OPEN.with_borrow_mut(|open| {
            let Some(view) = open else { return };
            let Some(relative) = tag.checked_sub(view.tag).filter(|offset| *offset < VIEW_SIZE) else { return };
            match (relative, event) {
                (0, Event::Dismissed) => { *open = None; }
                (SEARCH, Event::Input(query) | Event::Submit(query)) => {
                    failed = view.search(&query).is_err();
                }
                (row, Event::Press) => {
                    if let Some(index) = row.checked_sub(FIRST_ROW) {
                        copied = visible_name(&view.shown, index as usize);
                    }
                }
                _ => {}
            }
        });
        if let Some(name) = copied {
            copy(name);
            toast("Nom de l’icône copié.");
        }
        if failed {
            toast("Impossible d’actualiser le catalogue d’icônes.");
        }
    }
}
