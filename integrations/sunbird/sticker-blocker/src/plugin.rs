/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use exports::sunbird::plugin::rewrite_handler::Verdict;
use menu::{Changes, Item, Offer, Recent, MAX_STICKERS};
use message_menu_scope::Selection;
use rules::{Rules, Sticker};
use sunbird::plugin::{
    discord::{Interceptor, Method, Request, Response, Route},
    discord_write::intercept_responses,
    entities::{Body, Message, MessageFlags},
    gateway::{Filter, Payload, Subscription},
    host::{current_user, foreground_user},
    json::{Kind, Value},
    rewrite::intercept,
    settings::{Kind as SettingKind, Spec, SwitchSpec, Value as Setting, define, get},
    storage,
    ui::{Action, Choice, MessageAction, add_message_action, choose, current_place, toast},
};
use sunbird_sdk::{Api, Event};

const CREATE: u32 = 1;
const UPDATE: u32 = 2;
const HISTORY: u32 = 3;
const HIDE: u32 = 4;
const SHOW: u32 = 5;
const LISTS: [&str; 2] = ["sticker_items", "stickers"];
const BLOCKED: &str = "blockedStickers";
const DETAILS: &str = "showMessage";
const UNBLOCK: &str = "unblockSticker";
const RESET: &str = "resetStickerChoices";
const FAILED: &str = "Impossible de lire ou d’enregistrer le choix pour ce compte.";

struct Hooks {
    _actions: [Action; 2],
    _events: [Subscription; 2],
    _history: Interceptor,
}

struct Session {
    owner: u64,
    changes: Option<Changes>,
    rules: Rules,
    recent: Recent,
}

thread_local! {
    static HOOKS: RefCell<Option<Hooks>> = const { RefCell::new(None) };
    static BASE: RefCell<Rules> = RefCell::new(Rules::default());
    static ACTIVE: RefCell<Option<Session>> = const { RefCell::new(None) };
    static SHOWN: RefCell<Option<Offer>> = const { RefCell::new(None) };
    static REVISION: Cell<u64> = const { Cell::new(0) };
}

fn invalidate() {
    REVISION.set(REVISION.get().wrapping_add(1));
    SHOWN.set(None);
}

fn configure() -> Result<(), &'static str> {
    invalidate();
    let input = match get(BLOCKED) {
        Setting::Text(value) => value,
        _ => String::new(),
    };
    let rules = Rules::parse(&input, matches!(get(DETAILS), Setting::Switch(true)))?;
    ACTIVE.with_borrow_mut(|slot| {
        if let Some(session) = slot {
            session.rules = session.changes.as_ref().map_or_else(|| rules.clone(), |c| c.effective(&rules));
        }
    });
    BASE.set(rules);
    Ok(())
}

fn account() -> Option<u64> {
    rules::account(current_user(), foreground_user())
}

fn key(owner: u64) -> String {
    format!("StickerBlocker.v1.{owner}")
}

fn selected() -> Option<u64> {
    let owner = account();
    if ACTIVE.with_borrow(|slot| slot.as_ref().is_some_and(|s| Some(s.owner) != owner)) {
        invalidate();
        ACTIVE.set(None);
    }
    let owner = owner?;
    if ACTIVE.with_borrow(Option::is_none) {
        let changes = Changes::read(owner, storage::get(&key(owner)).as_deref());
        if account() != Some(owner) { return None; }
        let rules = BASE.with_borrow(|base| changes.as_ref().map_or_else(|| base.clone(), |c| c.effective(base)));
        ACTIVE.set(Some(Session { owner, changes, rules, recent: Recent::default() }));
    }
    Some(owner)
}

fn save(owner: u64, change: Option<(u64, bool)>) {
    if selected() != Some(owner) { return; }
    let Some(previous) = ACTIVE.with_borrow(|slot| slot.as_ref()?.changes.clone()) else { return toast(FAILED); };
    let mut next = Changes::default();
    if let Some((id, hide)) = change {
        next = previous.clone();
        if !BASE.with_borrow(|base| next.change(base, id, hide)) {
            return toast("Limite de 1 024 choix atteinte pour ce compte.");
        }
    }
    let key = key(owner);
    let value = next.encode(owner);
    if Changes::read(owner, storage::get(&key).as_deref()).as_ref() != Some(&previous)
        || account() != Some(owner) || storage::set(&key, &value).is_err()
        || storage::get(&key).as_deref() != Some(&value) || account() != Some(owner)
    {
        invalidate();
        ACTIVE.set(None);
        return toast(FAILED);
    }
    invalidate();
    ACTIVE.with_borrow_mut(|slot| {
        if let Some(session) = slot {
            session.rules = BASE.with_borrow(|base| next.effective(base));
            session.changes = Some(next);
        }
    });
    toast(match change {
        Some((_, true)) => "Sticker masqué pour ce compte au prochain chargement.",
        Some((_, false)) => "Sticker débloqué pour ce compte au prochain chargement.",
        None => "La liste commune s’appliquera au prochain chargement.",
    });
}

// Keep the host's JSON for each retained item, including unknown sticker metadata.
fn stickers<T>(message: &Value, key: &str, parse: impl Fn(Value, u64) -> Option<T>) -> Option<Vec<T>> {
    let Some(list) = message.get(key) else { return Some(Vec::new()) };
    if list.kind() == Kind::Null {
        return Some(Vec::new());
    }
    if list.kind() != Kind::Array {
        return None;
    }
    let items = list.items();
    if items.len() > MAX_STICKERS {
        return None;
    }
    items.into_iter().map(|item| {
        let id = rules::sticker_id(&item.get("id")?.text()?)?;
        parse(item, id)
    }).collect()
}

fn candidates(json: &Value) -> Option<Vec<Item>> {
    let [primary, legacy] = LISTS.map(|key| stickers(json, key, |item, id| {
        let format = item.get("format_type")?;
        if format.kind() != Kind::Number { return None; }
        let name = item.get("name").and_then(|value| value.text()).unwrap_or_default();
        Item::new(id, format.unsigned()?, &name)
    }));
    menu::reconcile(primary?, legacy?)
}

fn has_media(message: &Value) -> bool {
    ["attachments", "embeds", "components", "message_snapshots"].iter().any(|key| {
        message.get(key).is_some_and(|field| !field.items().is_empty())
    }) || message.get("poll").is_some_and(|field| field.kind() == Kind::Object)
}

fn apply(message: &Message, session: &mut Session, channel: u64, partial: bool) {
    let owner = session.owner;
    if session.rules.blocked.is_empty() && session.recent.is_empty() && SHOWN.with_borrow(Option::is_none) {
        return;
    }
    let json = message.json();
    if partial && LISTS.iter().all(|key| json.get(key).is_none()) { return; }
    let id = message.id();
    if let Some(id) = id {
        session.recent.forget(channel, id);
        if SHOWN.with_borrow(|slot| slot.as_ref().is_some_and(|offer| {
            offer.scope.channel == channel && offer.scope.message == id
        })) { invalidate(); }
    }
    if session.rules.blocked.is_empty() { return; }
    let [Some(items), Some(legacy)] = LISTS.map(|key| stickers(&json, key, |item, id| {
        Some(Sticker { id, json: item.to_text() })
    })) else { return };
    if items.is_empty() && legacy.is_empty() { return; }
    let Some(author) = message.author().and_then(|user| user.id()) else { return; };
    if !rules::incoming(owner, Some(author), channel, message.channel()) { return; }
    let content = message.content();
    let text = content.as_deref().or_else(|| (!partial).then_some(""));
    let media = text.is_some_and(|text| text.trim().is_empty()) && has_media(&json);
    let Some(edit) = session.rules.filter([items, legacy], text, media) else { return };
    let original = candidates(&json);
    if account() != Some(owner) { return; }
    if let Some(text) = edit.content
        && message.set_content(&text).is_err()
    {
        return;
    }
    for (key, replacement) in LISTS.into_iter().zip(edit.lists) {
        if let Some(array) = replacement && !json.set(key, &array) { return; }
    }
    if let (Some(id), Some(items)) = (id, original) {
        session.recent.remember(channel, id, author, &items, &session.rules);
    }
}

fn offer(message: &Message) -> Option<Offer> {
    let owner = selected()?;
    let place = current_place();
    let scope = Selection::new(
        Some(owner), place.channel, place.guild, message.channel(), message.guild(), message.id(),
    )?;
    if message.flags().intersects(
        MessageFlags::SOURCE_MESSAGE_DELETED | MessageFlags::EPHEMERAL | MessageFlags::LOADING
            | MessageFlags::GUILD_FEED_HIDDEN | MessageFlags::HIDDEN_SUSPENDED_USER
            | MessageFlags::IS_VOICE_MESSAGE | MessageFlags::HAS_SNAPSHOT | MessageFlags::IS_COMPONENTS_V2
    ) { return None; }
    let json = message.json();
    if json.kind() != Kind::Object
        || json.get("type").is_some_and(|t| t.kind() != Kind::Number || !matches!(t.unsigned(), Some(0 | 19)))
        || json.get("flags").is_some_and(|v| v.kind() != Kind::Number
            || v.unsigned().is_none_or(|n| u32::try_from(n).is_err()))
        || ["redacted", "deleted"].iter().any(|key| json.get(key).is_some_and(|value| {
            value.kind() != Kind::Null && value.boolean() != Some(false)
        }))
        || json.get("deleted_at").is_some_and(|value| value.kind() != Kind::Null)
    { return None; }
    let author = message.author()?.id()?;
    let items = candidates(&json)?;
    if account() != Some(owner) { return None; }
    ACTIVE.with_borrow(|slot| {
        let session = slot.as_ref()?;
        session.changes.as_ref()?;
        session.recent.offer(scope, author, items, &session.rules)
    })
}

fn choice(label: impl Into<String>) -> Choice {
    Choice { label: label.into(), icon: None, danger: false }
}

fn action(tag: u32, title: &str) -> Result<Action, String> {
    add_message_action(tag, &MessageAction {
        row: choice(title), priority: 0, conditional: true, children: Vec::new(),
    }).map_err(|error| error.name().to_owned())
}

async fn manage(key: &str) {
    if !matches!(key, UNBLOCK | RESET) { return; }
    let Some(owner) = selected() else { return toast(FAILED); };
    let Some((ids, changed)) = ACTIVE.with_borrow(|slot| {
        let session = slot.as_ref()?;
        let changed = session.changes.as_ref()? != &Changes::default();
        Some((session.rules.blocked.iter().copied().collect::<Vec<_>>(), changed))
    }) else { return toast(FAILED); };
    invalidate();
    let revision = REVISION.get();
    if key == RESET {
        if !changed { return toast("Ce compte utilise déjà la liste commune."); }
        let picked = choose(
            Some("Revenir à la liste commune ?".into()),
            Some("Les blocages et déblocages propres à ce compte seront effacés.".into()),
            vec![choice("Revenir à la liste commune"), choice("Annuler")],
        ).await;
        if picked == Some(0) && revision == REVISION.get() { save(owner, None); }
        return;
    }
    if ids.is_empty() { return toast("Aucun sticker bloqué sur ce compte."); }
    const PAGE: usize = 12;
    let mut start = 0;
    loop {
        let end = (start + PAGE).min(ids.len());
        let mut rows = ids[start..end].iter().map(|id| choice(format!("Débloquer {id}"))).collect::<Vec<_>>();
        if end < ids.len() { rows.push(choice("Page suivante")); }
        if start > 0 { rows.push(choice("Page précédente")); }
        let title = format!("Stickers bloqués · {} à {end} sur {}", start + 1, ids.len());
        let Some(index) = choose(Some(title), None, rows).await else { return; };
        if selected() != Some(owner) || revision != REVISION.get() { return; }
        let index = index as usize;
        if let Some(&id) = ids[start..end].get(index) {
            return save(owner, Some((id, false)));
        }
        if index == end - start && end < ids.len() { start = end; }
        else if start > 0 && index == end - start + usize::from(end < ids.len()) { start -= PAGE; }
        else { return; }
    }
}

struct MidnightcordStickerBlocker;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [rewrite, discord_write],
    description: "Masque ou débloque des stickers depuis le menu d’un message reçu, au prochain chargement.",
    author: "Midnightcord, port de StickerBlocker par Samwich",
    version: "0.1.0",
)]
impl Plugin for MidnightcordStickerBlocker {
    async fn init() -> Result<(), String> {
        define(&[
            Spec {
                key: BLOCKED.into(), title: "Stickers à masquer sur tous les comptes".into(),
                description: Some("Identifiants séparés par des virgules ou des retours à la ligne. Les choix du menu sont prioritaires pour le compte actif.".into()),
                kind: SettingKind::Multiline(String::new()),
            },
            Spec {
                key: DETAILS.into(), title: "Afficher les identifiants des stickers masqués".into(),
                description: Some("Un repère reste visible si le message serait vide.".into()),
                kind: SettingKind::Switch(SwitchSpec { default: false, holds: None }),
            },
            Spec {
                key: UNBLOCK.into(), title: "Débloquer un sticker pour ce compte".into(),
                description: Some("Choisis un identifiant. Le sticker reviendra au prochain chargement.".into()),
                kind: SettingKind::Button(None),
            },
            Spec {
                key: RESET.into(), title: "Revenir à la liste commune".into(),
                description: Some("Efface après confirmation les choix propres à ce compte.".into()),
                kind: SettingKind::Button(None),
            },
        ]);
        configure()?;
        let all = Filter { channel: None, guild: None, author: None };
        HOOKS.set(Some(Hooks {
            _actions: [action(HIDE, "Masquer un sticker")?, action(SHOW, "Débloquer un sticker")?],
            _events: [
                intercept(CREATE, Event::MessageCreate.name(), all).map_err(|e| e.name().to_owned())?,
                intercept(UPDATE, Event::MessageUpdate.name(), all).map_err(|e| e.name().to_owned())?,
            ],
            _history: intercept_responses(HISTORY, &Route {
                method: Some(Method::Get), endpoint: Api::Messages.into(),
            }),
        }));
        Ok(())
    }

    async fn setting_changed(_key: String, _value: Setting) {
        if let Err(error) = configure() { toast(&format!("Filtre inchangé. {error}")); }
    }

    async fn setting_pressed(key: String) {
        manage(&key).await;
    }

    async fn account_switched(_user: u64) {
        invalidate();
        ACTIVE.set(None);
    }

    fn action_visible(tag: u32, message: &Message) -> bool {
        if !matches!(tag, HIDE | SHOW) { return false; }
        let current = offer(message);
        let visible = current.as_ref().is_some_and(|o| !o.items(tag == HIDE).is_empty());
        invalidate();
        SHOWN.set(current);
        visible
    }

    async fn message_action(tag: u32, child: Option<u32>, message: &Message) {
        if child.is_some() || !matches!(tag, HIDE | SHOW) { return; }
        let Some(shown) = SHOWN.with_borrow(Clone::clone) else { return; };
        let hide = tag == HIDE;
        let items = shown.items(hide);
        if items.is_empty() || offer(message).as_ref() != Some(&shown) { return; }
        let revision = REVISION.get();
        let index = if items.len() == 1 { Some(0) } else {
            let title = if hide { "Quel sticker masquer ?" } else { "Quel sticker débloquer ?" };
            let rows = items.iter().map(|item| choice(item.label())).collect();
            choose(Some(title.into()), None, rows).await
        };
        if REVISION.get() != revision { return; }
        invalidate();
        let Some(index) = index else { return; };
        let Some(id) = shown.confirm(offer(message).as_ref(), hide, index as usize) else { return; };
        save(shown.scope.account, Some((id, hide)));
    }

    fn rewrite(tag: u32, payload: &Payload) -> Verdict {
        if matches!(tag, CREATE | UPDATE)
            && let (Some(_), Some(channel), Some(message)) = (selected(), payload.channel(), payload.message())
        {
            ACTIVE.with_borrow_mut(|slot| {
                if let Some(session) = slot {
                    apply(&message, session, channel, tag == UPDATE);
                }
            });
        }
        Verdict::Keep
    }

    async fn discord_rewrite_response(tag: u32, request: Request, status: u16, body: &Body) -> Option<Response> {
        if tag != HISTORY || request.method != Method::Get || status != 200 { return None; }
        selected()?;
        let channel = request.channel?;
        if body.json()?.kind() != Kind::Array { return None; }
        ACTIVE.with_borrow_mut(|slot| {
            let Some(session) = slot else { return };
            for message in body.messages().into_iter().take(100) {
                apply(&message, session, channel, false);
            }
        });
        // Only the client's copy of the successful GET response is edited.
        None
    }
}
