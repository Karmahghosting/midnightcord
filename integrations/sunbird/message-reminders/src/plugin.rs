/* Midnightcord port of MessageReminders. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::reminders::{
    Error, HOUR, MAX_BACKUP_BYTES, MessageMenuItem, POLL_INTERVAL, Reminders, Source, custom_date, date_text, selected_guild,
    still_selected_guild, storage_key, tomorrow,
};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    host::{self, local_offset, now},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    storage,
    types::Place,
    ui::{
        Action, Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, Input,
        InputStyle, MessageAction, Mounted, Node, Space, Stack, Text, TextStyle, UiError,
        add_message_action, copy, current_place, notify, open_dialog, toast,
    },
};

const ENABLED: &str = "messageRemindersEnabled";
const MANAGE: &str = "messageRemindersManage";
const TITLE: &str = "Mes rappels de messages";
const REMIND: u32 = 1;
const POLL: u32 = 2;
const DATE_INPUT: u32 = 1;
const CONFIRM_DATE: u32 = 2;
const BACK: u32 = 3;
const NEXT: u32 = 4;
const COPY: u32 = 5;
const SNOOZE_HOUR: u32 = 6;
const SNOOZE_TOMORROW: u32 = 7;
const REMOVE: u32 = 8;
const FIRST_ROW: u32 = 10;
const PAGE_SIZE: usize = 8;
const OPEN_IMPORT: u32 = 18;
const EXPORT: u32 = 19;
const IMPORT_INPUT: u32 = 20;
const PREVIEW_IMPORT: u32 = 21;
const SAVE_IMPORT: u32 = 22;
const VIEW_TAGS: u32 = 24;
const DATE_HINT: &str = "Date locale attendue au format AAAA-MM-JJ HH:MM, dans les 366 prochains jours.";

#[derive(Clone, Debug, Eq, PartialEq)]
struct Target {
    account: u64,
    channel: u64,
    guild: Option<u64>,
    source: Source,
}

enum Screen {
    Date { target: Target, field: Option<String> },
    List { page: usize, ids: Vec<String>, has_next: bool },
    Detail { page: usize, id: String },
    Import { page: usize, text: Option<String> },
    ConfirmImport { page: usize, previous: Reminders, incoming: Reminders },
}

struct View {
    account: u64,
    tag: u32,
    screen: Screen,
    _mount: Mounted,
}

thread_local! {
    static ACTIVE: Cell<bool> = const { Cell::new(false) };
    static POLLING: Cell<bool> = const { Cell::new(false) };
    static NEXT_TAG: Cell<u32> = const { Cell::new(32) };
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
    static MENU: RefCell<Option<Target>> = const { RefCell::new(None) };
    static VIEW: RefCell<Option<View>> = const { RefCell::new(None) };
}

fn account() -> Option<u64> {
    if !ACTIVE.get() { return None; }
    host::current_user().filter(|&value| value != 0)
}

fn present(target: &Target) -> bool {
    let place = current_place();
    account() == Some(target.account) && place.channel == Some(target.channel)
        && still_selected_guild(place.guild, target.guild)
}

fn target(message: &Message) -> Option<Target> {
    let owner = account()?;
    let place = current_place();
    let channel = place.channel?;
    if message.channel() != Some(channel)
        || message.flags().intersects(
            MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
                | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HIDDEN_SUSPENDED_USER,
        ) || message.author().and_then(|author| author.id()).is_none_or(|id| id == 0)
    { return None; }
    let guild = selected_guild(place.guild, message.guild())?;
    let target = Target { account: owner, channel, guild, source: Source::new(channel, message.id()?, guild)? };
    present(&target).then_some(target)
}

fn activate_poll() {
    if ACTIVE.get() && !POLLING.replace(true) { host::defer(POLL, 0); }
}

fn load(owner: u64) -> Result<(Option<String>, Reminders), Error> {
    if account() != Some(owner) { return Err(Error::Missing); }
    let raw = storage::get(&storage_key(owner));
    if account() != Some(owner) { return Err(Error::Missing); }
    let records = Reminders::read(raw.as_deref())?;
    Ok((raw, records))
}

fn persist(owner: u64, records: &Reminders) -> Result<(), Error> {
    let output = records.encode()?;
    if account() != Some(owner) { return Err(Error::Missing); }
    storage::set(&storage_key(owner), &output).map_err(|_| Error::Storage)
}

fn failure(error: Error) {
    let message = match error {
        Error::Date => DATE_HINT,
        Error::Limit => "La limite de 200 rappels est atteinte.",
        Error::Storage => "Impossible de lire ou d’enregistrer les rappels de ce compte.",
        Error::Missing => "Ce rappel n’est plus disponible.",
        Error::Backup => "Colle un export DataStore du compte actif de 512 Kio maximum.",
    };
    toast(message);
}

fn schedule(target: &Target, day: Result<u64, Error>) {
    if !present(target) { return; }
    let result = day.and_then(|due| {
        let (_, mut records) = load(target.account)?;
        records.add(target.source.clone(), now(), due)?;
        if !present(target) { return Err(Error::Missing); }
        persist(target.account, &records)
    });
    if !present(target) { return; }
    match result {
        Ok(()) => {
            VIEW.replace(None);
            toast("Rappel programmé.");
            activate_poll();
        }
        Err(error) => failure(error),
    }
}

fn poll(owner: u64) -> Option<u32> {
    let (previous, mut records) = load(owner).ok()?;
    let current_time = now();
    let due = records.mark_due(current_time);
    if due != 0 {
        if persist(owner, &records).is_err() { return Some(POLL_INTERVAL as u32); }
        if account() != Some(owner) {
            if let Some(previous) = previous { let _ = storage::set(&storage_key(owner), &previous); }
            return None;
        }
        let body = if due == 1 { "Un message attend ton retour.".to_owned() } else { format!("{due} rappels de messages sont prêts.") };
        notify("Rappels Midnightcord", Some(&body), false);
    }
    records.next_poll(current_time)
}

fn column(tag: u32) -> Result<Node, UiError> {
    Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))
}

fn label(root: &Node, tag: u32, text: String) -> Result<(), UiError> {
    root.insert(&Node::create(tag, &Component::Text(Text { value: text, style: TextStyle::Body, color: None }))?, None);
    Ok(())
}

fn button(root: &Node, tag: u32, text: &str, style: ButtonStyle) -> Result<(), UiError> {
    root.insert(&Node::create(tag, &Component::Button(Button {
        label: text.to_owned(), icon: None, style, active: false, disabled: false,
    }))?, None);
    Ok(())
}

fn show(owner: u64, title: &str, build: impl FnOnce(&Node, u32) -> Result<Screen, UiError>) {
    if account() != Some(owner) { return; }
    VIEW.replace(None);
    let tag = NEXT_TAG.get();
    let Some(next) = tag.checked_add(VIEW_TAGS) else { return; };
    NEXT_TAG.set(next);
    let view = (|| {
        let root = column(tag)?;
        let screen = build(&root, tag)?;
        let mounted = open_dialog(&Dialog { title: title.to_owned(), subtitle: None, size: DialogSize::Medium }, &root, None)?;
        Ok::<_, UiError>(View { account: owner, tag, screen, _mount: mounted })
    })();
    match view {
        Ok(view) if account() == Some(owner) => { VIEW.replace(Some(view)); }
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher les rappels sur cette version de Sunbird."),
    }
}

fn show_date(target: Target) {
    if !present(&target) { return; }
    show(target.account, "Choisir la date du rappel", |root, tag| {
        let field = date_text(now().saturating_add(HOUR), local_offset);
        label(root, tag, DATE_HINT.to_owned())?;
        root.insert(&Node::create(tag + DATE_INPUT, &Component::Input(Input {
            initial: field.clone().unwrap_or_default(), placeholder: "AAAA-MM-JJ HH:MM".to_owned(),
            style: InputStyle::Plain, multiline: false,
        }))?, None);
        button(root, tag + CONFIRM_DATE, "Programmer le rappel", ButtonStyle::Primary)?;
        Ok(Screen::Date { target, field })
    });
}

fn show_list(owner: u64, requested_page: usize) {
    let records = match load(owner) { Ok((_, records)) => records, Err(error) => return failure(error) };
    show(owner, TITLE, |root, tag| {
        let entries = records.list();
        let pages = entries.len().div_ceil(PAGE_SIZE).max(1);
        let page = requested_page.min(pages - 1);
        let has_next = page + 1 < pages;
        let mut ids = Vec::new();
        if entries.is_empty() { label(root, tag, "Aucun rappel sur ce compte.".to_owned())?; }
        else {
            let moment = now();
            for record in entries.iter().skip(page * PAGE_SIZE).take(PAGE_SIZE) {
                let date = date_text(record.due_at, local_offset).unwrap_or_else(|| "Date locale indisponible".to_owned());
                let status = if record.due_at <= moment { "À traiter" } else { "Prévu" };
                let description = format!("{status} · {date} · Message {}", record.source.message_id());
                button(root, tag + FIRST_ROW + ids.len() as u32, &description, ButtonStyle::Secondary)?;
                ids.push(record.id.clone());
            }
            if page != 0 { button(root, tag + BACK, "Page précédente", ButtonStyle::Ghost)?; }
            if has_next { button(root, tag + NEXT, "Page suivante", ButtonStyle::Ghost)?; }
        }
        button(root, tag + OPEN_IMPORT, "Importer des rappels", ButtonStyle::Secondary)?;
        if !entries.is_empty() {
            button(root, tag + EXPORT, "Copier l’export des rappels", ButtonStyle::Secondary)?;
        }
        Ok(Screen::List { page, ids, has_next })
    });
}

fn show_import(owner: u64, page: usize) {
    show(owner, "Importer des rappels", |root, tag| {
        label(root, tag, "Colle le JSON d’un export DataStore Classic ou d’un export de rappels Midnightcord (512 Kio maximum).".to_owned())?;
        root.insert(&Node::create(tag + IMPORT_INPUT, &Component::Input(Input {
            initial: String::new(), placeholder: "JSON des rappels".to_owned(), style: InputStyle::Plain, multiline: true,
        }))?, None);
        button(root, tag + PREVIEW_IMPORT, "Vérifier le contenu", ButtonStyle::Primary)?;
        button(root, tag + BACK, "Retour aux rappels", ButtonStyle::Ghost)?;
        Ok(Screen::Import { page, text: None })
    });
}

fn preview_import(owner: u64, page: usize, input: Option<String>) {
    let result = (|| {
        let (_, previous) = load(owner)?;
        let current_time = now();
        let incoming = Reminders::read_backup(input.as_deref().ok_or(Error::Backup)?, owner, current_time)?;
        let plan = previous.plan_import(&incoming, current_time)?;
        Ok::<_, Error>((previous, incoming, plan.added, plan.skipped))
    })();
    if account() != Some(owner) { return; }
    let (previous, incoming, added, skipped) = match result {
        Ok(result) => result,
        Err(error) => return failure(error),
    };
    if added == 0 { return toast("Aucun nouveau rappel à ajouter."); }
    show(owner, "Confirmer l’import des rappels", |root, tag| {
        label(root, tag, format!("{added} à ajouter · {skipped} déjà présents. Les échéances passées seront consultables sans notification."))?;
        button(root, tag + SAVE_IMPORT, "Confirmer l’import", ButtonStyle::Primary)?;
        button(root, tag + BACK, "Retour aux rappels", ButtonStyle::Ghost)?;
        Ok(Screen::ConfirmImport { page, previous, incoming })
    });
}

fn save_import(owner: u64, page: usize, previous: Reminders, incoming: Reminders) {
    let records = match load(owner) { Ok((_, records)) => records, Err(error) => return failure(error) };
    if records != previous {
        toast("La liste des rappels a changé. Relance l’import.");
        return show_list(owner, page);
    }
    let result = records.plan_import(&incoming, now())
        .and_then(|plan| { persist(owner, &plan.records)?; Ok(plan.added) });
    if account() != Some(owner) { return; }
    match result {
        Ok(added) => {
            toast(&if added == 1 { "Un rappel importé.".to_owned() } else { format!("{added} rappels importés.") });
            show_list(owner, page);
            activate_poll();
        }
        Err(error) => failure(error),
    }
}

fn copy_export(owner: u64) {
    let result = load(owner).and_then(|(_, records)| {
        if records.list().is_empty() { return Err(Error::Missing); }
        records.encode_backup(owner)
    });
    if account() != Some(owner) { return; }
    match result {
        Ok(backup) => {
            copy(&backup);
            toast("Export DataStore des rappels copié.");
        }
        Err(error) => failure(error),
    }
}

fn show_detail(owner: u64, page: usize, id: String) {
    let records = match load(owner) { Ok((_, records)) => records, Err(error) => return failure(error) };
    let Some(record) = records.list().iter().find(|row| row.id == id) else { return failure(Error::Missing); };
    show(owner, "Gérer ce rappel", |root, tag| {
        let date = date_text(record.due_at, local_offset).unwrap_or_else(|| "Date locale indisponible".to_owned());
        label(root, tag, format!("{date} · Message {}", record.source.message_id()))?;
        button(root, tag + COPY, "Copier le lien du message", ButtonStyle::Primary)?;
        button(root, tag + SNOOZE_HOUR, "Reporter de 1 h", ButtonStyle::Secondary)?;
        button(root, tag + SNOOZE_TOMORROW, "Reporter à demain 9 h", ButtonStyle::Secondary)?;
        button(root, tag + REMOVE, "Supprimer le rappel", ButtonStyle::Danger)?;
        button(root, tag + BACK, "Retour aux rappels", ButtonStyle::Ghost)?;
        Ok(Screen::Detail { page, id })
    });
}

fn detail_press(owner: u64, page: usize, id: &str, action: u32) {
    if action == BACK { return show_list(owner, page); }
    if !matches!(action, COPY | SNOOZE_HOUR | SNOOZE_TOMORROW | REMOVE) { return; }
    let result = (|| {
        let (_, mut records) = load(owner)?;
        if action == COPY {
            let record = records.list().iter().find(|record| record.id == id).ok_or(Error::Missing)?;
            if account() != Some(owner) { return Err(Error::Missing); }
            copy(&record.source.link());
            return Ok(());
        }
        let time = now();
        match action {
            SNOOZE_HOUR => records.snooze(id, time, time.saturating_add(HOUR))?,
            SNOOZE_TOMORROW => records.snooze(id, time, tomorrow(time, local_offset)?)?,
            REMOVE => records.remove(id)?,
            _ => return Ok(()),
        }
        persist(owner, &records)
    })();
    if account() != Some(owner) { return; }
    if let Err(error) = result { return failure(error); }
    if action == COPY { toast("Lien du message copié."); }
    else {
        show_list(owner, page);
        activate_poll();
    }
}

fn reset_context() {
    MENU.replace(None);
    VIEW.replace(None);
}

struct MidnightcordMessageReminders;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    description: "Programme et gère des rappels locaux depuis les messages dans Discord.",
    version: "0.1.0",
    author: "Midnightcord",
    enabled: false,
)]
impl Plugin for MidnightcordMessageReminders {
    async fn init() -> Result<(), String> {
        define(&[
            Spec {
                key: ENABLED.to_owned(), title: "Activer les rappels de messages".to_owned(),
                description: Some("Les échéances et liens restent sur cet appareil, séparés par compte.".to_owned()),
                kind: Kind::Switch(SwitchSpec { default: false, holds: None }),
            },
            Spec { key: MANAGE.to_owned(), title: TITLE.to_owned(), description: None, kind: Kind::Button(None) },
        ]);
        let action = add_message_action(REMIND, &MessageAction {
            row: Choice { label: "Me rappeler ce message".to_owned(), icon: None, danger: false },
            priority: 0, conditional: true,
            children: MessageMenuItem::OPTIONS.into_iter()
                .map(|(_, label)| Choice { label: label.to_owned(), icon: None, danger: false }).collect(),
        }).map_err(|error| error.name().to_owned())?;
        ACTION.set(Some(action));
        ACTIVE.set(matches!(get(ENABLED), Value::Switch(true)));
        activate_poll();
        Ok(())
    }

    async fn setting_changed(key: String, _value: Value) {
        if key == ENABLED {
            ACTIVE.set(matches!(get(ENABLED), Value::Switch(true)));
            reset_context();
            activate_poll();
        }
    }

    async fn setting_pressed(key: String) {
        if key != MANAGE { return; }
        if let Some(owner) = account() { show_list(owner, 0); }
        else { toast("Active les rappels dans les réglages et vérifie ton compte Discord."); }
    }

    async fn account_switched(_user: u64) {
        reset_context();
        activate_poll();
    }

    async fn deferred(tag: u32, _id: u64) {
        if tag != POLL { return; }
        while let Some(delay) = account().and_then(poll) { host::sleep(delay).await; }
        POLLING.set(false);
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        if tag != REMIND { return false; }
        let candidate = target(message);
        let visible = candidate.is_some();
        MENU.replace(candidate);
        visible
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != REMIND { return; }
        let Some(selected) = MENU.take() else { return; };
        if target(message).as_ref() != Some(&selected) { return; }
        let time = now();
        match MessageMenuItem::at(child) {
            Some(MessageMenuItem::InAnHour) => schedule(&selected, Ok(time.saturating_add(HOUR))),
            Some(MessageMenuItem::Tomorrow) => schedule(&selected, tomorrow(time, local_offset)),
            Some(MessageMenuItem::CustomDate) => show_date(selected),
            Some(MessageMenuItem::Manage) => show_list(selected.account, 0),
            None => {}
        }
    }

    async fn ui_event(tag: u32, event: Event, _place: Place) {
        let Some(owner) = account() else { return; };
        let deferred = VIEW.with_borrow_mut(|open| {
            let view = open.as_mut()?;
            if view.account != owner { return None; }
            let relative = tag.checked_sub(view.tag).filter(|delta| *delta < VIEW_TAGS)?;
            if relative == 0 && matches!(event, Event::Dismissed) {
                *open = None;
                return None;
            }
            match (&mut view.screen, relative, event) {
                (Screen::Date { target, field }, DATE_INPUT, Event::Input(input) | Event::Submit(input)) => {
                    if present(target) { *field = (input.len() <= 24).then_some(input); }
                    None
                }
                (Screen::Date { target, field }, CONFIRM_DATE, Event::Press) => {
                    let result = field.as_deref().ok_or(Error::Date).and_then(|text| custom_date(text, now(), local_offset));
                    Some(ManagerAction::Schedule(target.clone(), result))
                }
                (Screen::List { page, .. }, BACK, Event::Press) if *page != 0 => Some(ManagerAction::List(*page - 1)),
                (Screen::List { page, has_next: true, .. }, NEXT, Event::Press) => Some(ManagerAction::List(*page + 1)),
                (Screen::List { page, .. }, OPEN_IMPORT, Event::Press) => Some(ManagerAction::ShowImport(*page)),
                (Screen::List { .. }, EXPORT, Event::Press) => Some(ManagerAction::Export),
                (Screen::List { page, ids, .. }, row, Event::Press) if row >= FIRST_ROW => {
                    ids.get((row - FIRST_ROW) as usize).map(|id| ManagerAction::Detail(*page, id.clone()))
                }
                (Screen::Detail { page, id }, button, Event::Press) => Some(ManagerAction::Press(*page, id.clone(), button)),
                (Screen::Import { text, .. }, IMPORT_INPUT, Event::Input(input) | Event::Submit(input)) => {
                    *text = (input.len() <= MAX_BACKUP_BYTES).then_some(input);
                    None
                }
                (Screen::Import { page, text }, PREVIEW_IMPORT, Event::Press) => Some(ManagerAction::PreviewImport(*page, text.clone())),
                (Screen::Import { page, .. } | Screen::ConfirmImport { page, .. }, BACK, Event::Press) => Some(ManagerAction::List(*page)),
                (Screen::ConfirmImport { page, previous, incoming }, SAVE_IMPORT, Event::Press) =>
                    Some(ManagerAction::SaveImport(*page, previous.clone(), incoming.clone())),
                _ => None,
            }
        });
        match deferred {
            Some(ManagerAction::Schedule(target, date)) => schedule(&target, date),
            Some(ManagerAction::List(page)) => show_list(owner, page),
            Some(ManagerAction::Detail(page, id)) => show_detail(owner, page, id),
            Some(ManagerAction::Press(page, id, action)) => detail_press(owner, page, &id, action),
            Some(ManagerAction::ShowImport(page)) => show_import(owner, page),
            Some(ManagerAction::PreviewImport(page, field)) => preview_import(owner, page, field),
            Some(ManagerAction::SaveImport(page, previous, incoming)) => save_import(owner, page, previous, incoming),
            Some(ManagerAction::Export) => copy_export(owner),
            None => {}
        }
    }
}

enum ManagerAction {
    Schedule(Target, Result<u64, Error>),
    List(usize),
    Detail(usize, String),
    Press(usize, String, u32),
    ShowImport(usize),
    PreviewImport(usize, Option<String>),
    SaveImport(usize, Reminders, Reminders),
    Export,
}
