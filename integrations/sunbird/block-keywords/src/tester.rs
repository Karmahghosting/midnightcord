/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use crate::{Options, UiEvent, account, rules::Preview};
use crate::sunbird::plugin::ui::{
    Align, Component, Dialog, DialogSize, Input, InputStyle, Mounted, Node, Scroll, Space, Stack,
    Text, TextStyle, UiError, open_dialog, toast,
};

pub const TITLE: &str = "Tester les mots et expressions";
type ResultRow = Result<bool, &'static str>;

thread_local! {
    static OPEN: RefCell<Option<Tester>> = const { RefCell::new(None) };
    static LAST_TAG: Cell<u32> = const { Cell::new(0) };
}

struct Tester {
    _dialog: Mounted,
    owner: u64,
    tag: u32,
    preview: Preview,
    rows: Vec<(Node, ResultRow)>,
}

fn row(pattern: &str, result: ResultRow) -> Component {
    let (value, style, color) = match result {
        Ok(true) => (format!("Trouvé · {pattern}"), TextStyle::Body, Some(0x289E65)),
        Ok(false) => (format!("Absent · {pattern}"), TextStyle::Muted, None),
        Err(error) => (format!("Erreur · {pattern} · {error}"), TextStyle::Body, Some(0xE05258)),
    };
    Component::Text(Text { value, style, color })
}

impl Tester {
    fn show(owner: u64, tag: u32, preview: Preview, subtitle: String) -> Result<Self, UiError> {
        let root = Node::create(tag, &Component::Column(Stack {
            gap: Space::Sm, align: Align::Stretch, wrap: false,
        }))?;
        root.insert(&Node::create(tag + 1, &Component::Input(Input {
            initial: String::new(), placeholder: "Écris ou colle un texte à tester…".to_owned(),
            style: InputStyle::Plain, multiline: true,
        }))?, None);
        let list = Node::create(tag, &Component::Scroll(Scroll { max_height: Some(320), columns: 1 }))?;
        let mut rows = Vec::new();
        for (pattern, result) in preview.results("") {
            let node = Node::create(tag, &row(pattern, result))?;
            list.insert(&node, None);
            rows.push((node, result));
        }
        if rows.iter().any(|(_, result)| result.is_err()) {
            root.insert(&Node::create(tag, &Component::Text(Text {
                value: "La liste contient des erreurs et ne peut pas être appliquée.".to_owned(),
                style: TextStyle::Label, color: None,
            }))?, None);
        }
        root.insert(&list, None);
        let dialog = open_dialog(&Dialog {
            title: TITLE.to_owned(), subtitle: Some(subtitle), size: DialogSize::Medium,
        }, &root, None)?;
        Ok(Self { _dialog: dialog, owner, tag, preview, rows })
    }

    fn update(&mut self, sample: &str) -> Result<(), UiError> {
        for ((node, previous), (pattern, result)) in self.rows.iter_mut().zip(self.preview.results(sample)) {
            if *previous != result {
                node.update(&row(pattern, result))?;
                *previous = result;
            }
        }
        Ok(())
    }
}

pub fn close() {
    drop(OPEN.take());
}

pub fn open(options: Options) {
    let Some(owner) = account() else {
        close();
        toast("Le compte Discord actif n’a pas pu être identifié.");
        return;
    };
    if OPEN.with_borrow(|slot| slot.as_ref().is_some_and(|view| view.owner == owner)) { return; }
    close();
    let preview = match Preview::new(&options.words, options.regex, options.sensitive) {
        Ok(preview) => preview,
        Err(error) => return toast(error),
    };
    let mode = if options.regex { "Expressions Rust" } else { "Mots entiers" };
    let case = if options.sensitive { "majuscules respectées" } else { "majuscules ignorées" };
    let tag = LAST_TAG.get().wrapping_add(2).max(2);
    LAST_TAG.set(tag);
    match Tester::show(owner, tag, preview, format!("{mode} · {case}")) {
        Ok(view) if account() == Some(owner) => OPEN.set(Some(view)),
        Ok(_) => {}
        Err(_) => toast("Impossible d’ouvrir le testeur de mots et d’expressions."),
    }
}

pub fn handle(tag: u32, event: UiEvent) {
    OPEN.with_borrow_mut(|slot| {
        let Some(view) = slot else { return };
        if account() != Some(view.owner) || (tag == view.tag && matches!(event, UiEvent::Dismissed)) {
            *slot = None;
        } else if tag == view.tag + 1
            && let UiEvent::Input(sample) | UiEvent::Submit(sample) = event
            && view.update(&sample).is_err()
        {
            *slot = None;
            toast("Impossible d’actualiser le testeur.");
        }
    });
}
