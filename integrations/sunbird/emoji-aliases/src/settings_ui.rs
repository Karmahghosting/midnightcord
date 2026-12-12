/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use crate::plugin::{
    exports::sunbird::plugin::ui_handler::Event,
    sunbird::plugin::{
        settings::{Kind, Spec, define},
        ui::{
            Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, Input, InputStyle,
            Mounted, Node, Scroll, Space, Stack, Text, TextStyle, UiError, choose, open_dialog,
            toast,
        },
    },
};

use crate::{
    aliases::Aliases,
    manager::{Draft, EMOJI, FIRST_ROW, NAME, ROOT, SAVE, Scope},
    plugin::{ACCOUNT_UNKNOWN, current_account, load_aliases, save_aliases},
};

const OPEN_KEY: &str = "openEmojiAliases";
const TITLE: &str = "Alias d’émojis Unicode";

thread_local! {
    static LAST_TAG: Cell<u32> = const { Cell::new(0) };
    static OPEN: RefCell<Option<AliasDialog>> = const { RefCell::new(None) };
}

struct AliasDialog {
    _mounted: Mounted,
    scope: Scope,
    rows: Vec<(String, String)>,
    draft: Draft,
    confirming: bool,
}

impl AliasDialog {
    fn open(scope: Scope, aliases: &Aliases) -> Result<Self, UiError> {
        let root = column(scope.base)?;
        for (tag, placeholder) in [(NAME, "Nom de l’alias"), (EMOJI, "Un émoji Unicode")] {
            let input = Node::create(
                scope.base + tag,
                &Component::Input(Input {
                    initial: String::new(),
                    placeholder: placeholder.to_owned(),
                    style: InputStyle::Plain,
                    multiline: false,
                }),
            )?;
            root.insert(&input, None);
        }

        let rows: Vec<_> = aliases
            .rows()
            .map(|(name, emoji)| (name.to_owned(), emoji.to_owned()))
            .collect();
        if rows.is_empty() {
            let empty = Node::create(
                scope.base,
                &Component::Text(Text {
                    value: "Aucun alias sur ce compte.".to_owned(),
                    style: TextStyle::Muted,
                    color: None,
                }),
            )?;
            root.insert(&empty, None);
        } else {
            let list = Node::create(
                scope.base,
                &Component::Scroll(Scroll {
                    max_height: Some(260),
                    columns: 1,
                }),
            )?;
            for (index, (name, emoji)) in rows.iter().enumerate() {
                let tag = scope.base + FIRST_ROW + index as u32;
                let row = button(tag, format!("Retirer :{name}: {emoji}"), ButtonStyle::Ghost)?;
                list.insert(&row, None);
            }
            root.insert(&list, None);
        }

        let footer = column(scope.base)?;
        let save = button(scope.base + SAVE, "Enregistrer l’alias".to_owned(), ButtonStyle::Primary)?;
        footer.insert(&save, None);
        let mounted = open_dialog(
            &Dialog {
                title: TITLE.to_owned(),
                subtitle: None,
                size: DialogSize::Medium,
            },
            &root,
            Some(&footer),
        )?;

        Ok(Self {
            _mounted: mounted,
            scope,
            rows,
            draft: Draft::default(),
            confirming: false,
        })
    }
}

fn column(tag: u32) -> Result<Node, UiError> {
    Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))
}

fn button(tag: u32, label: String, style: ButtonStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button { label, icon: None, style, active: false, disabled: false }))
}

pub fn register() {
    define(&[Spec {
        key: OPEN_KEY.to_owned(),
        title: "Gérer les alias d’émojis".to_owned(),
        description: None,
        kind: Kind::Button(None),
    }]);
}

pub fn close() {
    drop(OPEN.take());
}

fn show(account: u64) -> Result<(), &'static str> {
    if current_account() != Some(account) {
        return Err(ACCOUNT_UNKNOWN);
    }
    let aliases = load_aliases(account)?;
    let scope = Scope::next(account, LAST_TAG.get()).ok_or("Impossible d’ouvrir les alias d’émojis.")?;
    LAST_TAG.set(scope.base);
    close();
    let dialog = AliasDialog::open(scope, &aliases).map_err(|_| "Impossible d’afficher les alias d’émojis.")?;
    if current_account() != Some(account) {
        return Err(ACCOUNT_UNKNOWN);
    }
    OPEN.set(Some(dialog));
    Ok(())
}

pub fn setting_pressed(key: &str) {
    if key != OPEN_KEY {
        return;
    }
    let Some(account) = current_account() else {
        close();
        toast(ACCOUNT_UNKNOWN);
        return;
    };
    if OPEN.with_borrow(|open| open.as_ref().is_some_and(|view| view.scope.account == account)) {
        return;
    }
    close();
    if let Err(message) = show(account) {
        toast(message);
    }
}

fn owns(scope: Scope) -> bool {
    current_account() == Some(scope.account)
        && OPEN.with_borrow(|open| open.as_ref().is_some_and(|view| view.scope == scope))
}

fn save(scope: Scope, aliases: &Aliases, message: &'static str) -> Result<(), &'static str> {
    if !owns(scope) {
        return Err(ACCOUNT_UNKNOWN);
    }
    let response = save_aliases(scope.account, aliases, message)?;
    if owns(scope) {
        toast(&response);
        show(scope.account)?;
    }
    Ok(())
}

fn add_alias(scope: Scope) -> Result<(), &'static str> {
    let mut aliases = load_aliases(scope.account)?;
    OPEN.with_borrow(|open| {
        let view = open.as_ref().filter(|view| view.scope == scope).ok_or(ACCOUNT_UNKNOWN)?;
        let (name, emoji) = view.draft.values()?;
        aliases.insert(name, emoji)
    })?;
    save(scope, &aliases, "Alias enregistré.")
}

async fn remove_alias(scope: Scope, index: usize) -> Result<(), &'static str> {
    let row = OPEN.with_borrow_mut(|open| {
        let view = open.as_mut().filter(|view| view.scope == scope && !view.confirming)?;
        let row = view.rows.get(index)?.clone();
        view.confirming = true;
        Some(row)
    });
    let Some((name, emoji)) = row else { return Ok(()) };
    let choice = choose(
        Some("Retirer cet alias ?".to_owned()),
        Some(format!(":{name}: {emoji}")),
        vec![
            Choice { label: "Retirer l’alias".to_owned(), icon: None, danger: true },
            Choice { label: "Annuler".to_owned(), icon: None, danger: false },
        ],
    ).await;
    if !owns(scope) {
        return Ok(());
    }
    OPEN.with_borrow_mut(|open| {
        if let Some(view) = open.as_mut().filter(|view| view.scope == scope) {
            view.confirming = false;
        }
    });
    if choice != Some(0) {
        return Ok(());
    }
    let mut aliases = load_aliases(scope.account)?;
    aliases.remove_if_unchanged(&name, &emoji)?;
    save(scope, &aliases, "Alias retiré.")
}

pub async fn handle(tag: u32, event: Event) {
    let account = current_account();
    let Some(scope) = OPEN.with_borrow(|open| open.as_ref().map(|view| view.scope)) else {
        return;
    };
    if account != Some(scope.account) {
        close();
        return;
    }
    let Some(relative) = scope.relative(account, tag) else { return };
    let result = match (relative, event) {
        (ROOT, Event::Dismissed) => { close(); return; }
        (NAME | EMOJI, Event::Input(text) | Event::Submit(text)) => {
            OPEN.with_borrow_mut(|open| {
                if let Some(view) = open.as_mut().filter(|view| view.scope == scope && !view.confirming) {
                    view.draft.update(relative, text);
                }
            });
            return;
        }
        (SAVE, Event::Press) => {
            if OPEN.with_borrow(|open| open.as_ref().is_some_and(|view| view.confirming)) {
                return;
            }
            add_alias(scope)
        }
        (row, Event::Press) if row >= FIRST_ROW => remove_alias(scope, (row - FIRST_ROW) as usize).await,
        _ => return,
    };
    if let Err(message) = result
        && current_account() == Some(scope.account)
    {
        toast(message);
    }
}
