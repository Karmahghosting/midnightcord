/*
 * Midnightcord port of the SendTimestamps composer picker.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::timestamp::{
    CivilTime, FORMATS, Picker, Scope, Selection, TimeError, current_civil_time, format_for, resolve_local,
    timestamp_markup,
};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    host::{current_user, local_offset, now},
    types::{Icon, Place},
    ui::{
        Align, Button, ButtonStyle, Component, Dialog, DialogSize, Input, InputStyle, Mounted,
        Node, Select, SelectEntry, Space, Stack, Text, TextStyle, UiError, current_place,
        insert_composer, mount, open_dialog, toast,
    },
};
use sunbird_sdk::Slot;

const COMPOSER: u32 = 1;
const ROOT: u32 = 0;
const DATE: u32 = 1;
const FORMAT: u32 = 2;
const PREVIEW: u32 = 3;
const INSERT: u32 = 4;
const FIRST_DIALOG: u32 = 8;
const CALENDAR_ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M19 3h-1V1h-2v2H8V1H6v2H5c-1.11 0-2 .89-2 2v14c0 1.11.89 2 2 2h14c1.11 0 2-.89 2-2V5c0-1.11-.89-2-2-2zm0 16H5V8h14v11zM7 10h5v5H7z"/></svg>"#;

thread_local! {
    static BUTTON: RefCell<Option<Mounted>> = const { RefCell::new(None) };
    static OPEN: RefCell<Option<ActiveDialog>> = const { RefCell::new(None) };
    static DIALOG_TAG: Cell<u32> = const { Cell::new(FIRST_DIALOG) };
}

struct ActiveDialog {
    _mounted: Mounted,
    tag: u32,
    picker: Picker,
    preview: Node,
    confirm: Node,
    error: &'static str,
}

fn context(place: Place) -> Option<Scope> {
    Some(Scope {
        account: current_user().filter(|&id| id != 0)?,
        channel: place.channel.filter(|&id| id != 0)?,
        guild: place.guild,
    })
}

fn same_scope(scope: Scope) -> bool {
    context(current_place()) == Some(scope)
}

fn panel(gap: Space) -> Component {
    Component::Column(Stack { gap, align: Align::Stretch, wrap: false })
}

fn label(value: String, style: TextStyle) -> Component {
    Component::Text(Text { value, style, color: None })
}

fn insert_button(disabled: bool) -> Component {
    Component::Button(Button {
        label: "Insérer dans le message".to_owned(), icon: None, style: ButtonStyle::Primary,
        active: false, disabled,
    })
}

fn read_local(text: &str) -> Result<Selection, &'static str> {
    let civil = CivilTime::parse(text.trim()).ok_or("Date attendue au format AAAA-MM-JJ HH:MM.")?;
    let instant = resolve_local(civil, local_offset).map_err(|error| match error {
        TimeError::MissingOffset => "Le fuseau horaire de cet appareil est indisponible.",
        TimeError::Nonexistent => "Cette heure locale n’existe pas. Vérifie la date et le passage à l’heure d’été.",
    })?;
    Ok(Selection { civil, instant })
}

fn preview_text(picker: Picker, error: &str, now: i64) -> String {
    let Some(selection) = picker.selection else { return error.to_owned() };
    let Selection { civil, instant } = selection;
    let approximate = civil.preview(picker.format, instant.seconds, now);
    let note = if instant.ambiguous { "\nHeure répétée : première occurrence." } else { "" };
    format!("Aperçu local : {approximate}\n{}{note}", timestamp_markup(instant, picker.format))
}

fn show_picker(scope: Scope) -> Result<ActiveDialog, UiError> {
    let tag = DIALOG_TAG.get().wrapping_add(FIRST_DIALOG).max(FIRST_DIALOG);
    DIALOG_TAG.set(tag);
    let now_ms = now();
    let initial = local_offset(now_ms).and_then(|offset| current_civil_time(now_ms, offset))
        .map(|civil| civil.to_string()).unwrap_or_default();
    let (selection, error) = match read_local(&initial) {
        Ok(selection) => (Some(selection), ""),
        Err(error) => (None, error),
    };
    let picker = Picker { scope, format: FORMATS[0], selection };
    let root = Node::create(tag + ROOT, &panel(Space::Sm))?;
    root.insert(&Node::create(tag + ROOT, &label("Date et heure locales".to_owned(), TextStyle::Label))?, None);
    root.insert(
        &Node::create(tag + DATE, &Component::Input(Input {
            initial, placeholder: "AAAA-MM-JJ HH:MM".to_owned(), style: InputStyle::Plain, multiline: false,
        }))?,
        None,
    );
    root.insert(
        &Node::create_select(tag + FORMAT, &Select {
            entries: FORMATS.iter().map(|format| SelectEntry {
                value: if format.key.is_empty() { "default" } else { format.key }.to_owned(),
                label: format.label.to_owned(),
            }).collect(),
            selected: Some("default".to_owned()),
        })?,
        None,
    );
    let preview = Node::create(tag + PREVIEW, &label(preview_text(picker, error, now_seconds()), TextStyle::Body))?;
    root.insert(&preview, None);
    let confirm = Node::create(tag + INSERT, &insert_button(selection.is_none()))?;
    // The confirmation is in the page body. Enter in the date field must never
    // invoke the dialog's default footer action and insert an unconfirmed date.
    root.insert(&confirm, None);
    let mounted = open_dialog(&Dialog {
        title: "Insérer un horodatage".to_owned(),
        subtitle: None,
        size: DialogSize::Medium,
    }, &root, None)?;
    Ok(ActiveDialog { _mounted: mounted, tag, picker, preview, confirm, error })
}

fn now_seconds() -> i64 {
    i64::try_from(now() / 1000).unwrap_or(i64::MAX)
}

impl ActiveDialog {
    fn refresh(&self) {
        let _ = self.preview.update(&label(preview_text(self.picker, self.error, now_seconds()), TextStyle::Body));
        let _ = self.confirm.update(&insert_button(self.picker.selection.is_none()));
    }

    fn edit_date(&mut self, value: &str) {
        match read_local(value) {
            Ok(selection) => {
                self.picker.selection = Some(selection);
                self.error = "";
            }
            Err(error) => {
                self.picker.selection = None;
                self.error = error;
            }
        }
        self.refresh();
    }

    fn choose_format(&mut self, value: &str) {
        if let Some(format) = format_for(if value == "default" { "" } else { value }) {
            self.picker.format = format;
            self.refresh();
        }
    }
}

struct MidnightcordTimestampPicker;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Insère un horodatage Discord depuis le sélecteur du composeur.",
    author: "Midnightcord, port de SendTimestamps",
    version: "0.1.0",
    enabled: false,
)]
impl Plugin for MidnightcordTimestampPicker {
    async fn init() -> Result<(), String> {
        let button = Node::create(COMPOSER, &Component::Button(Button {
            label: "Insérer un horodatage".to_owned(),
            icon: Some(Icon::Svg(CALENDAR_ICON.to_owned())),
            style: ButtonStyle::Icon, active: false, disabled: false,
        })).map_err(|error| error.name())?;
        let mounted = mount(Slot::ComposerActions.name(), &button).map_err(|error| error.name())?;
        BUTTON.set(Some(mounted));
        Ok(())
    }

    async fn account_switched(_user: u64) {
        OPEN.replace(None);
    }

    async fn ui_event(tag: u32, event: Event, place: Place) {
        if tag == COMPOSER && matches!(event, Event::Press) {
            let Some(scope) = context(place).filter(|&scope| same_scope(scope)) else { return };
            if OPEN.with_borrow(|opened| opened.as_ref().is_some_and(|dialog| dialog.picker.scope == scope)) {
                return;
            }
            OPEN.replace(None);
            match show_picker(scope) {
                Ok(dialog) => { OPEN.set(Some(dialog)); }
                Err(_) => toast("Impossible d’ouvrir le sélecteur d’horodatage."),
            }
            return;
        }

        let Some((base, scope)) = OPEN.with_borrow(|opened| opened.as_ref().map(|dialog| (dialog.tag, dialog.picker.scope))) else {
            return;
        };
        let Some(relative) = tag.checked_sub(base).filter(|&delta| delta <= INSERT) else { return };
        if !same_scope(scope) || matches!((relative, &event), (ROOT, Event::Dismissed)) {
            OPEN.replace(None);
            return;
        }
        match (relative, event) {
            (DATE, Event::Input(value) | Event::Submit(value)) => OPEN.with_borrow_mut(|opened| {
                if let Some(dialog) = opened { dialog.edit_date(&value); }
            }),
            (FORMAT, Event::Input(value)) => OPEN.with_borrow_mut(|opened| {
                if let Some(dialog) = opened { dialog.choose_format(&value); }
            }),
            (INSERT, Event::Press) => {
                let Some(draft) = OPEN.with_borrow(|opened| opened.as_ref()?.picker.draft(context(current_place())?)) else {
                    return;
                };
                if insert_composer(&draft).is_ok() { OPEN.replace(None); }
                else { toast("Le champ du message n’est pas disponible."); }
            }
            _ => {}
        }
    }
}
