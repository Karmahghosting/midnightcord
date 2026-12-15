/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use sunbird::plugin::{
    entities::{Message, MessageFlags},
    gateway::{Filter, Payload, Subscription, subscribe},
    host::{current_user, defer, sleep},
    json::{Kind as JsonKind, Value as JsonValue},
    settings::{Choice as SettingChoice, Kind, Select, Spec, Value, define, get},
    types::Place,
    ui::{
        Action, Align, Choice, Component, Dialog, DialogSize, MessageAction, Mounted, Node, Space,
        Stack, Text, TextStyle, UiError, add_message_action, current_place, open_dialog, toast,
    },
};
use sunbird_sdk::Event as GatewayEvent;

use crate::{
    converter::{Converter, Units, has_text},
    message_menu_scope::Selection,
};

const TITLE: &str = "Convertisseur d’unités";
const LABEL: &str = "Convertir les unités";
const SETTINGS_UNITS: &str = "unitConverterUnits";
const MENU: u32 = 1;
const WATCH: u32 = 2;

thread_local! {
    static FILTER: RefCell<Option<Converter>> = const { RefCell::new(None) };
    static ACTION: RefCell<Option<Action>> = const { RefCell::new(None) };
    static VIEW: RefCell<Option<View>> = const { RefCell::new(None) };
    static NEXT_TAG: Cell<u32> = const { Cell::new(3) };
}

struct View {
    tag: u32,
    selection: Selection,
    _mount: Mounted,
    _subscriptions: Vec<Subscription>,
}

fn units() -> Units {
    match get(SETTINGS_UNITS) {
        Value::Text(value) if value == "metric" => Units::Metric,
        _ => Units::Imperial,
    }
}

fn still_selected(selection: Selection) -> bool {
    let place = current_place();
    place.channel == Some(selection.channel)
        && (place.guild.is_none() || place.guild == selection.guild)
        && current_user() == Some(selection.account)
}

fn false_or_unset(value: Option<JsonValue>) -> bool {
    value.is_none_or(|value| value.kind() == JsonKind::Null || value.boolean() == Some(false))
}

fn read_message(message: &Message) -> Option<(Selection, String)> {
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
    let json = message.json();
    if json.kind() != JsonKind::Object
        || json.get("type").is_some_and(|kind| {
            kind.kind() != JsonKind::Null && !matches!(kind.integer(), Some(0 | 19))
        })
        || ["deleted", "hidden", "redacted", "unavailable"].into_iter().any(|key| !false_or_unset(json.get(key)))
        || json.get("deleted_at").is_some_and(|value| value.kind() != JsonKind::Null)
    {
        return None;
    }
    let content = message.content().filter(|content| has_text(content))?;
    still_selected(selection).then_some((selection, content))
}

fn open(tag: u32, values: Vec<String>) -> Result<Mounted, UiError> {
    let root = Node::create(tag, &Component::Column(Stack {
        gap: Space::Sm, align: Align::Stretch, wrap: false,
    }))?;
    for value in values {
        root.insert(&Node::create(tag, &Component::Text(Text {
            value, style: TextStyle::Body, color: None,
        }))?, None);
    }
    open_dialog(&Dialog { title: TITLE.to_owned(), subtitle: None, size: DialogSize::Small }, &root, None)
}

fn show(selection: Selection, values: Vec<String>) {
    let tag = NEXT_TAG.get();
    let Some(next) = tag.checked_add(1) else { return; };
    NEXT_TAG.set(next);
    VIEW.take();
    let filter = Filter { channel: Some(selection.channel), guild: None, author: None };
    let subscriptions = [GatewayEvent::MessageUpdate, GatewayEvent::MessageDelete, GatewayEvent::MessageDeleteBulk]
        .into_iter().filter_map(|event| subscribe(tag, event.name(), filter).ok()).collect();
    if !still_selected(selection) { return; }
    match open(tag, values) {
        Ok(mount) if still_selected(selection) => {
            VIEW.set(Some(View { tag, selection, _mount: mount, _subscriptions: subscriptions }));
            defer(WATCH, u64::from(tag));
        }
        Ok(_) => {}
        Err(_) => toast("Impossible d’ouvrir le convertisseur d’unités."),
    }
}

fn view_selection(tag: u32) -> Option<Selection> {
    VIEW.with_borrow(|slot| {
        let view = slot.as_ref().filter(|view| view.tag == tag)?;
        Some(view.selection)
    })
}

struct MidnightcordUnitConverter;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [gateway],
    enabled: false,
    description: "Convertit les seules mesures affichables du message choisi.",
    author: "Midnightcord, port de UnitConverter par sadan",
    version: "0.1.0",
)]
impl Plugin for MidnightcordUnitConverter {
    async fn init() -> Result<(), String> {
        FILTER.set(Some(Converter::new().map_err(|_| "Impossible d’initialiser les mesures.".to_owned())?));
        define(&[Spec {
            key: SETTINGS_UNITS.to_owned(), title: "Système d’unités".to_owned(), description: None,
            kind: Kind::Select(Select {
                options: [("imperial", "Impérial"), ("metric", "Métrique")].into_iter()
                    .map(|(value, label)| SettingChoice { value: value.to_owned(), label: label.to_owned() }).collect(),
                default: "imperial".to_owned(),
            }),
        }]);
        let action = add_message_action(MENU, &MessageAction {
            row: Choice { label: LABEL.to_owned(), icon: None, danger: false },
            priority: 0, conditional: true, children: Vec::new(),
        }).map_err(|error| error.name().to_owned())?;
        ACTION.set(Some(action));
        Ok(())
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        tag == MENU && read_message(message).is_some()
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if tag != MENU || child.is_some() { return; }
        let Some((selection, content)) = read_message(message) else { return; };
        let result = FILTER.with_borrow(|slot| {
            slot.as_ref().map(|converter| converter.summarize(&content, units()))
        });
        if !still_selected(selection) { return; }
        match result {
            Some(values) if !values.is_empty() => show(selection, values),
            _ => toast("Aucune unité à convertir avec ce système."),
        }
    }

    async fn setting_changed(key: String, _value: Value) {
        if key == SETTINGS_UNITS { VIEW.take(); }
    }

    async fn account_switched(_user: u64) {
        VIEW.take();
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        let Some(selection) = view_selection(tag) else { return; };
        if payload.channel() != Some(selection.channel)
            || payload.guild().is_some_and(|guild| Some(guild) != selection.guild)
        {
            return;
        }
        let changed = match payload.event().parse::<GatewayEvent>() {
            Ok(GatewayEvent::MessageUpdate | GatewayEvent::MessageDelete) => payload.id() == Some(selection.message),
            Ok(GatewayEvent::MessageDeleteBulk) => {
                payload.json().get("ids").filter(|ids| ids.kind() == JsonKind::Array).is_some_and(|ids| {
                    ids.items().into_iter().take(100)
                        .any(|id| id.text().and_then(|id| id.parse().ok()) == Some(selection.message))
                })
            }
            _ => false,
        };
        if changed { VIEW.take(); }
    }

    async fn deferred(tag: u32, id: u64) {
        let Ok(view_tag) = u32::try_from(id) else { return; };
        if tag != WATCH || view_selection(view_tag).is_none() { return; }
        sleep(1_000).await;
        let Some(selection) = view_selection(view_tag) else { return; };
        if still_selected(selection) { defer(WATCH, id); }
        else { VIEW.take(); }
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        if matches!(event, UiEvent::Dismissed) && view_selection(tag).is_some() { VIEW.take(); }
    }
}
