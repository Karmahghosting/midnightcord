/*
 * Midnightcord port of VoiceChannelLog by Sqaaakoi, thororen and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
    rc::Rc,
};
use exports::sunbird::plugin::ui_handler::Event as UiEvent;
use crate::avatar::AvatarPage;
use crate::blocked_users::{BlockedUsers, Scope, decode_rows};
use crate::journal::{Action, Entry, Filters, Flags, Journal, Location, Room, SelfMuteFlags};
use crate::private_call::{Observation, Peer, Pending};
use crate::soundboard::{EFFECT_EVENT, SoundboardFeed, sound_url, soundboard_event};
use crate::view::{
    CLEAR, CLOSE, DIALOG, EVENTS_PER_PAGE, OLDER, Press, RECENT, SOUNDS, SoundAction, SoundRequest, TAG_COUNT,
    InlineSoundPage, PageCalendar, ViewToken, last_page, page_entries, page_press, sound_actions, sound_choice, sound_rows,
};
use crate::voice_batch::{BatchValue, GuildRoster, VoiceBatchFeed, read_batch, read_guild_roster};
use sunbird::plugin::{
    gateway::{Filter, Payload, Subscription, subscribe},
    host,
    json::{Kind, Value},
    settings::{Kind as SettingKind, Spec, SwitchSpec, Value as SettingValue, define, get},
    soundboard_media::{SaveResult, SaveTicket, Sound, new_save_ticket, save_for_foreground, save_wav_for_foreground},
    soundboard_preview::{PreviewResult, PreviewTicket, Sound as PreviewSound, new_preview_ticket, preview_for_foreground},
    stores::{Cell, sql},
    types::Place,
    ui::{
        Action as MenuHandle, Align, Button, ButtonStyle, Choice, Component, Dialog, DialogSize, Image,
        MenuAction, MenuTarget, Mounted, Node, Panel, PanelButton, Space, Stack, Text, TextStyle,
        UiError, UserPanel, add_menu_action, add_user_panel, choose, copy, current_place, mount, open_dialog, toast,
    },
};
use sunbird_sdk::{Event, Slot};

const READY: u32 = 1;
const VOICE: u32 = 2;
const MENU: u32 = 3;
const HEADER: u32 = 4;
const RELATIONSHIP_CHANGE: u32 = 5;
const GUILD_ROSTER: u32 = 6;
const PRIVATE_CALL: u32 = 7;
const READ_BLOCKED: u32 = 1;
const READ_PRIVATE: u32 = 2;
const READ_AVATARS: u32 = 3;
const FIRST_PANEL_TAG: u32 = 10;
const OPEN_KEY: &str = "openVoiceChannelLog";
const LOG_TITLE: &str = "Journal vocal";
const CLEAR_TITLE: &str = "Effacer le journal";
const SOUND_TITLE: &str = "Sons du soundboard";
const PREVIEW_VOLUME: &str = "soundboardVolume";
const DEFAULT_PREVIEW_LEVEL: f64 = 0.5;
const PREVIEW_LIMIT: u8 = 20;

const BLOCKED_SQL: &str = include_str!("blocked_users.sql");
const PRIVATE_SQL: &str = include_str!("private_call.sql");

struct Switch {
    key: &'static str,
    title: &'static str,
    description: Option<&'static str>,
    default: bool,
}

impl Switch {
    const fn new(key: &'static str, title: &'static str) -> Self {
        Self { key, title, description: None, default: true }
    }

    fn spec(&self) -> Spec {
        Spec {
            key: self.key.to_owned(), title: self.title.to_owned(),
            description: self.description.map(str::to_owned),
            kind: SettingKind::Switch(SwitchSpec { default: self.default, holds: None }),
        }
    }

    fn load(&self) -> bool {
        match get(self.key) {
            SettingValue::Switch(on) => on,
            _ => self.default,
        }
    }
}

const JOIN_LEAVE: Switch = Switch::new("logJoinLeave", "Arrivées et départs observés");
const SOUNDBOARD: Switch = Switch {
    description: Some("Journalise les sons reçus dans ton appel. Les actions exigent que le salon de l’appel soit affiché."),
    ..Switch::new("logSoundboard", "Sons du soundboard")
};
const MUTE_DEAFEN: Switch = Switch::new("logMuteDeafen", "Micro et son coupés (client et serveur)");
const VIDEO: Switch = Switch::new("logVideo", "Caméras");
const STREAM: Switch = Switch::new("logStream", "Partages d’écran");
const IGNORE_BLOCKED: Switch = Switch {
    description: Some("Vérifie le cache du compte actif avant de consigner les autres participants."),
    default: false,
    ..Switch::new("ignoreBlockedUsers", "Ignorer les utilisateurs bloqués")
};

fn define_settings() {
    define(&[
        Spec {
            key: OPEN_KEY.to_owned(),
            title: "Ouvrir le journal vocal".to_owned(),
            description: Some("Affiche les événements confirmés de ton appel en cours.".to_owned()),
            kind: SettingKind::Button(None),
        },
        JOIN_LEAVE.spec(), SOUNDBOARD.spec(), MUTE_DEAFEN.spec(), VIDEO.spec(), STREAM.spec(), IGNORE_BLOCKED.spec(),
        Spec {
            key: PREVIEW_VOLUME.to_owned(),
            title: "Volume de l’aperçu du soundboard".to_owned(),
            description: Some("De 0 à 1. La valeur 0 désactive l’aperçu.".to_owned()),
            kind: SettingKind::Number(DEFAULT_PREVIEW_LEVEL),
        },
    ]);
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Surface {
    Panel,
    Dialog,
}

struct LogDialog {
    _mounted: Mounted,
    root: Node,
    title: Node,
    history: Node,
    inline_sounds: Option<InlineSoundPage>,
    actions: Node,
    avatars: AvatarPage,
    recent: Node,
    older: Node,
    sounds: Node,
    clear: Node,
}

fn dialog_text(value: String, style: TextStyle) -> Component {
    Component::Text(Text { value, style, color: None })
}

fn dialog_button(label: &str, style: ButtonStyle, disabled: bool) -> Component {
    Component::Button(Button {
        label: label.to_owned(), icon: None, style, active: false, disabled,
    })
}

impl LogDialog {
    fn open(tag: u32, content: &Panel, journal: &Journal, blocked_ready: bool, inline_sounds: Option<InlineSoundPage>) -> Result<Self, UiError> {
        let root = Node::create(tag + DIALOG, &Component::Column(Stack {
            gap: Space::Sm, align: Align::Stretch, wrap: false,
        }))?;
        let title = Node::create(tag + DIALOG, &Self::page_label(content))?;
        let avatars = AvatarPage::default();
        let history = Self::history(tag + DIALOG, journal, 0, blocked_ready, &avatars, inline_sounds)?;
        root.insert(&title, None);
        root.insert(&history, None);

        let actions = Node::create(tag + DIALOG, &Component::Row(Stack {
            gap: Space::Sm, align: Align::Center, wrap: true,
        }))?;
        let recent = Node::create(tag + RECENT, &dialog_button("Récent", ButtonStyle::Secondary, !Self::has_action(content, tag + RECENT)))?;
        let older = Node::create(tag + OLDER, &dialog_button("Ancien", ButtonStyle::Secondary, !Self::has_action(content, tag + OLDER)))?;
        let sounds = Node::create(tag + SOUNDS, &dialog_button(SOUND_TITLE, ButtonStyle::Secondary, !Self::has_action(content, tag + SOUNDS)))?;
        let clear = Node::create(tag + CLEAR, &dialog_button(CLEAR_TITLE, ButtonStyle::Danger, !Self::has_action(content, tag + CLEAR)))?;
        let close = Node::create(tag + CLOSE, &dialog_button("Fermer", ButtonStyle::Secondary, false))?;
        actions.insert(&recent, None);
        actions.insert(&older, None);
        actions.insert(&sounds, None);
        actions.insert(&clear, None);
        actions.insert(&close, None);
        root.insert(&actions, None);

        let mounted = open_dialog(&Dialog {
            title: LOG_TITLE.to_owned(),
            subtitle: None,
            size: DialogSize::Medium,
        }, &root, None)?;
        Ok(Self { _mounted: mounted, root, title, history, inline_sounds, actions, avatars, recent, older, sounds, clear })
    }

    fn history(
        tag: u32, journal: &Journal, index: usize, blocked_ready: bool, avatars: &AvatarPage,
        inline_sounds: Option<InlineSoundPage>,
    ) -> Result<Node, UiError> {
        let history = Node::create(tag, &Component::Column(Stack {
            gap: Space::Sm, align: Align::Stretch, wrap: false,
        }))?;
        let mut entries = page_entries(journal, index).peekable();
        let empty = entries.peek().is_none();
        let now = host::now();
        let now_offset = (!empty).then(|| host::local_offset(now)).flatten();
        let mut calendar = PageCalendar::new(now, now_offset);
        let mut sound_choice = 0;
        for entry in entries {
            let row = Node::create(tag, &Component::Row(Stack {
                gap: Space::Sm, align: Align::Center, wrap: true,
            }))?;
            let picture = avatars.urls.get(&entry.user).and_then(|url| {
                Node::create(tag, &Component::Image(Image { url: url.clone(), width: 28, height: 28 })).ok()
            });
            let marker = match picture {
                Some(image) => image,
                None => Node::create(tag, &dialog_text(avatar::initials(entry.name.as_deref()), TextStyle::Label))?,
            };
            row.insert(&marker, None);
            let details = Node::create(tag, &Component::Column(Stack {
                gap: Space::Xs, align: Align::Start, wrap: false,
            }))?;
            let label = Node::create(tag, &dialog_text(entry_label(entry, false), TextStyle::Body))?;
            details.insert(&label, None);
            if let Some(stamp) = calendar.row(entry.at_ms, host::local_offset(entry.at_ms)) {
                if let Some(heading) = stamp.heading {
                    let day = Node::create(tag, &dialog_text(heading, TextStyle::Label))?;
                    history.insert(&day, None);
                }
                let at = Node::create(tag, &dialog_text(stamp.time, TextStyle::Muted))?;
                details.insert(&at, None);
            }
            row.insert(&details, None);
            if matches!(entry.action, Action::Soundboard(Some(_))) {
                if let Some((preview_tag, save_tag)) = inline_sounds.and_then(|page| page.tags(sound_choice)) {
                    if let Some(preview_tag) = preview_tag {
                        let play = Node::create(preview_tag, &dialog_button("Écouter", ButtonStyle::Secondary, false))?;
                        row.insert(&play, None);
                    }
                    let save = Node::create(save_tag, &dialog_button("Enregistrer", ButtonStyle::Secondary, false))?;
                    row.insert(&save, None);
                }
                sound_choice += 1;
            }
            history.insert(&row, None);
        }
        if let Some(notice) = history_notice(blocked_ready, empty) {
            let status = Node::create(tag, &dialog_text(notice.to_owned(), TextStyle::Muted))?;
            history.insert(&status, None);
        }
        Ok(history)
    }

    fn page_label(content: &Panel) -> Component {
        let page = content.title.strip_prefix(LOG_TITLE).and_then(|text| text.strip_prefix(" · "));
        dialog_text(page.map_or_else(|| content.title.clone(), |page| format!("Page {page}")), TextStyle::Label)
    }

    fn has_action(content: &Panel, tag: u32) -> bool {
        content.buttons.iter().any(|button| button.tag == tag)
    }

    fn update(
        &mut self, tag: u32, content: &Panel, journal: &Journal, index: usize, blocked_ready: bool,
        inline_sounds: Option<InlineSoundPage>,
    ) {
        let _ = self.title.update(&Self::page_label(content));
        let history = Self::history(tag + DIALOG, journal, index, blocked_ready, &self.avatars, inline_sounds);
        self.root.remove(&self.history);
        self.inline_sounds = None;
        if let Ok(history) = history {
            self.root.insert(&history, Some(&self.actions));
            self.history = history;
            self.inline_sounds = inline_sounds;
        }
        let _ = self.recent.update(&dialog_button("Récent", ButtonStyle::Secondary, !Self::has_action(content, tag + RECENT)));
        let _ = self.older.update(&dialog_button("Ancien", ButtonStyle::Secondary, !Self::has_action(content, tag + OLDER)));
        let _ = self.sounds.update(&dialog_button(SOUND_TITLE, ButtonStyle::Secondary, !Self::has_action(content, tag + SOUNDS)));
        let _ = self.clear.update(&dialog_button(CLEAR_TITLE, ButtonStyle::Danger, !Self::has_action(content, tag + CLEAR)));
    }
}

enum LogHandle {
    Panel(UserPanel),
    Dialog(LogDialog),
}

impl LogHandle {
    fn surface(&self) -> Surface {
        match self {
            Self::Panel(_) => Surface::Panel,
            Self::Dialog(_) => Surface::Dialog,
        }
    }
}

struct LogView {
    first_tag: u32,
    scope: Scope,
    index: usize,
    revision: u64,
    blocked_ready: bool,
    sound_enabled: bool,
    pending: bool,
    sound: Option<ActiveSound>,
    handle: LogHandle,
}

impl LogView {
    fn paint(&mut self, journal: &Journal, preview: bool, next_tag: &mut u32) {
        let content = render_log(journal, self.index, self.first_tag, self.blocked_ready, self.sound_enabled);
        match &mut self.handle {
            LogHandle::Panel(panel) => panel.update(Some(&content)),
            LogHandle::Dialog(dialog) => {
                let request = SoundRequest {
                    view: ViewToken { scope: self.scope, first_tag: self.first_tag },
                    page: self.index,
                    revision: journal.revision(),
                };
                let sounds = (self.blocked_ready && self.sound_enabled)
                    .then(|| InlineSoundPage::allocate(request, journal, preview, next_tag)).flatten();
                dialog.update(self.first_tag, &content, journal, self.index, self.blocked_ready, sounds);
            }
        }
    }

    fn cancel_sound(&mut self) {
        if self.sound.take().is_some() {
            self.pending = false;
        }
    }
}

#[derive(Clone)]
enum SoundTicket {
    Save { handle: Rc<SaveTicket>, wav: bool },
    Preview { handle: Rc<PreviewTicket>, volume: u8 },
}

impl SoundTicket {
    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Save { handle: left, .. }, Self::Save { handle: right, .. }) => Rc::ptr_eq(left, right),
            (Self::Preview { handle: left, .. }, Self::Preview { handle: right, .. }) => Rc::ptr_eq(left, right),
            _ => false,
        }
    }

    async fn run(&self, sound: Sound) -> SoundResult {
        match self {
            Self::Save { handle, wav } => SoundResult::Save(if *wav {
                save_wav_for_foreground(handle, sound).await
            } else {
                save_for_foreground(handle, sound).await
            }),
            Self::Preview { handle, volume } => {
                let Sound { account, guild, channel, sound_id } = sound;
                SoundResult::Preview(preview_for_foreground(handle, PreviewSound {
                    account, guild, channel, sound_id, volume: *volume,
                }).await)
            }
        }
    }
}

struct ActiveSound {
    sender: u64,
    ticket: SoundTicket,
}

impl Drop for ActiveSound {
    fn drop(&mut self) {
        match &self.ticket {
            SoundTicket::Save { handle, .. } => handle.cancel(),
            SoundTicket::Preview { handle, .. } => handle.cancel(),
        }
    }
}

enum SoundResult {
    Save(SaveResult),
    Preview(PreviewResult),
}

enum ViewRequest {
    Clear(ViewToken),
    Sound { request: SoundRequest, preview: bool, choices: Vec<Choice> },
    StartSound(SoundTicket, Sound),
}

#[derive(Default)]
struct State {
    subscriptions: Vec<Subscription>,
    soundboard: SoundboardFeed<Subscription>,
    voice_batch: VoiceBatchFeed<Subscription>,
    menu: Option<MenuHandle>,
    header: Option<Mounted>,
    tried_header: bool,
    view: Option<LogView>,
    next_view_tag: u32,
    next_avatar_ticket: u64,
    journal: Journal,
    filters: Option<Filters>,
    ignore_blocked: bool,
    relationship_events: bool,
    blocked: BlockedUsers,
    private: Pending,
    preview_volume: u8,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

impl State {
    fn load_options(&mut self, account: Option<u64>) {
        let ignore_blocked = IGNORE_BLOCKED.load();
        if self.ignore_blocked != ignore_blocked {
            self.ignore_blocked = ignore_blocked;
            self.journal.invalidate_roster();
            if ignore_blocked {
                self.journal.retain_people(|user| Some(user) == account);
            }
        }
        let level = match get(PREVIEW_VOLUME) {
            SettingValue::Number(level) if level.is_finite() => level.clamp(0.0, 1.0),
            _ => DEFAULT_PREVIEW_LEVEL,
        };
        self.preview_volume = (level * f64::from(PREVIEW_LIMIT)).round() as u8;
        let soundboard = SOUNDBOARD.load();
        if !soundboard && self.sound_enabled() { self.journal.drop_sound_links(); }
        self.filters = Some(Filters {
            join_leave: JOIN_LEAVE.load(), soundboard, mute_deafen: MUTE_DEAFEN.load(),
            video: VIDEO.load(), stream: STREAM.load(),
        });
    }

    fn blocked_ready(&self) -> bool {
        !self.ignore_blocked || self.blocked.available()
    }

    fn sound_enabled(&self) -> bool {
        self.filters.is_some_and(|filters| filters.soundboard)
    }

    fn allows_peer(&self, account: u64, room: Room, user: u64) -> bool {
        !self.ignore_blocked || self.blocked.allows(Scope { account, room }, user)
    }

    fn queue_private(&mut self, scope: Scope, entry: Observation) {
        match self.private.queue(scope, entry) {
            Ok(Some(ticket)) => host::defer(READ_PRIVATE, ticket),
            Err(()) => self.journal.reset_private_observations(),
            Ok(None) => {}
        }
    }

    fn close_view(&mut self) {
        if let Some(view) = self.view.take()
            && let LogHandle::Panel(panel) = view.handle
        {
            panel.update(None);
        }
    }

    fn refresh(&mut self, account: Option<u64>) {
        let room = self.journal.room(account);
        let private_visible = room.is_some_and(|room| room.guild.is_none() && selected(room));
        self.private.follow(account.zip(room.filter(|_| private_visible))
            .map(|(account, room)| Scope { account, room }));
        if room.is_some_and(|room| room.guild.is_none()) && !private_visible {
            self.journal.reset_private_observations();
        }
        let scope = account.zip(room).filter(|_| self.ignore_blocked && self.relationship_events)
            .map(|(account, room)| Scope { account, room });
        if let Some(ticket) = self.blocked.set_scope(scope) {
            host::defer(READ_BLOCKED, ticket);
        }
        // A batch can carry its guild on the envelope or on each row.
        self.voice_batch.update(account.zip(room), self.filters.is_some(), |tag, _| {
            let scope = Filter { channel: None, guild: None, author: None };
            subscribe(tag, Event::VoiceStateUpdateBatch.name(), scope).ok()
        });
        self.soundboard.update(account.zip(room), self.filters.is_some_and(|filters| filters.soundboard), |tag, room| {
            subscribe(tag, EFFECT_EVENT, Filter { channel: Some(room.channel), guild: room.guild, author: None }).ok()
        });
        let Some(room) = room else {
            self.close_view();
            self.header = None;
            self.tried_header = false;
            return;
        };
        if self.view.as_ref().is_some_and(|view| {
            view.scope.room != room || Some(view.scope.account) != account || (room.guild.is_none() && !private_visible)
        }) {
            self.close_view();
        }
        if !self.tried_header {
            self.tried_header = true;
            self.header = Node::create(HEADER, &Component::Button(Button {
                label: LOG_TITLE.to_owned(),
                icon: None,
                style: ButtonStyle::Ghost,
                active: false,
                disabled: false,
            })).and_then(|node| mount(Slot::HeaderActions.name(), &node)).ok();
        }
        let revision = self.journal.revision();
        let blocked_ready = self.blocked_ready();
        let sound_enabled = self.sound_enabled();
        let cancel_sound = self.view.as_ref().is_some_and(|view| view.sound.as_ref().is_some_and(|sound| {
            !sound_enabled || !blocked_ready || !self.allows_peer(view.scope.account, view.scope.room, sound.sender)
                || matches!(sound.ticket, SoundTicket::Preview { volume, .. } if volume != self.preview_volume)
                || visible_sound_account(view.scope.room) != Some(view.scope.account)
        }));
        if cancel_sound && let Some(view) = &mut self.view {
            view.cancel_sound();
        }
        if let Some(view) = &mut self.view {
            let mut paint = view.revision != revision || view.blocked_ready != blocked_ready || view.sound_enabled != sound_enabled;
            view.index = view.index.min(last_page(self.journal.entries().count()));
            let preview = self.preview_volume > 0;
            if let LogHandle::Dialog(dialog) = &mut view.handle {
                paint |= dialog.inline_sounds.is_some_and(|sounds| sounds.preview != preview);
                let users = if blocked_ready && host::foreground_user() == account {
                    avatar::visible_users(&self.journal, view.index)
                } else {
                    BTreeSet::new()
                };
                if dialog.avatars.follow(users) {
                    paint = true;
                    if !dialog.avatars.users.is_empty()
                        && let Some(ticket) = self.next_avatar_ticket.checked_add(1)
                    {
                        self.next_avatar_ticket = ticket;
                        dialog.avatars.pending = Some(ticket);
                        host::defer(READ_AVATARS, ticket);
                    }
                }
            }
            view.revision = revision;
            view.blocked_ready = blocked_ready;
            view.sound_enabled = sound_enabled;
            if paint { view.paint(&self.journal, preview, &mut self.next_view_tag); }
        }
    }

    fn avatar_request(&self, account: Option<u64>, ticket: u64) -> Option<(Scope, BTreeSet<u64>)> {
        let view = self.view.as_ref()?;
        let LogHandle::Dialog(dialog) = &view.handle else { return None };
        let scope = view.scope;
        if dialog.avatars.pending != Some(ticket) || account != Some(scope.account)
            || host::foreground_user() != account || self.journal.room(account) != Some(scope.room)
            || (scope.room.guild.is_none() && !selected(scope.room)) || !self.blocked_ready()
            || dialog.avatars.users != avatar::visible_users(&self.journal, view.index)
        {
            return None;
        }
        Some((scope, dialog.avatars.users.clone()))
    }

    fn finish_avatars(&mut self, account: Option<u64>, ticket: u64, urls: BTreeMap<u64, String>) {
        if self.avatar_request(account, ticket).is_none() {
            return;
        }
        if let Some(view) = &mut self.view && let LogHandle::Dialog(dialog) = &mut view.handle
            && dialog.avatars.finish(ticket, urls)
        {
            view.paint(&self.journal, self.preview_volume > 0, &mut self.next_view_tag);
        }
    }

    fn open(&mut self, scope: Scope, surface: Surface) -> Result<(), UiError> {
        if surface == Surface::Dialog
            && self.view.as_ref().is_some_and(|view| view.scope == scope && view.handle.surface() == surface)
        {
            return Ok(());
        }
        self.close_view();
        let first_tag = self.next_view_tag.max(FIRST_PANEL_TAG);
        self.next_view_tag = first_tag.checked_add(TAG_COUNT).ok_or(UiError::Failed)?;
        let blocked_ready = self.blocked_ready();
        let sound_enabled = self.sound_enabled();
        let content = render_log(&self.journal, 0, first_tag, blocked_ready, sound_enabled);
        let handle = match surface {
            Surface::Panel => LogHandle::Panel(add_user_panel(Some(&content))?),
            Surface::Dialog => {
                let request = SoundRequest {
                    view: ViewToken { scope, first_tag }, page: 0, revision: self.journal.revision(),
                };
                let sounds = (blocked_ready && sound_enabled).then(|| {
                    InlineSoundPage::allocate(request, &self.journal, self.preview_volume > 0, &mut self.next_view_tag)
                }).flatten();
                LogHandle::Dialog(LogDialog::open(first_tag, &content, &self.journal, blocked_ready, sounds)?)
            }
        };
        self.view = Some(LogView {
            first_tag, scope, index: 0, revision: self.journal.revision(), blocked_ready, sound_enabled,
            pending: false, sound: None, handle,
        });
        Ok(())
    }

    fn view_press(&mut self, account: Option<u64>, tag: u32) -> Option<ViewRequest> {
        let view = self.view.as_mut()?;
        if !view.pending && let LogHandle::Dialog(dialog) = &view.handle
            && let Some(sounds) = dialog.inline_sounds
            && let Some((choice, action)) = sounds.press(tag)
        {
            if visible_sound_account(view.scope.room) != Some(view.scope.account) {
                toast("Affiche le salon de l’appel pour accéder au son.");
                return None;
            }
            return self.start_sound(sounds.request, choice, action)
                .map(|(ticket, sound)| ViewRequest::StartSound(ticket, sound));
        }
        let action = page_press(view.scope, account, self.journal.room(account), view.first_tag, tag,
            view.index, last_page(self.journal.entries().count()));
        match action {
            Some(Press::Close) => self.close_view(),
            Some(Press::Page(index)) if index != view.index => {
                view.cancel_sound();
                view.index = index;
                view.paint(&self.journal, self.preview_volume > 0, &mut self.next_view_tag);
            }
            Some(Press::Clear(request)) if !view.pending && self.journal.entries().next().is_some()
                && (request.scope.room.guild.is_some() || selected(request.scope.room)) =>
            {
                view.pending = true;
                return Some(ViewRequest::Clear(request));
            }
            Some(Press::Sound(token)) if !view.pending && view.blocked_ready && view.sound_enabled => {
                if visible_sound_account(token.scope.room) != Some(token.scope.account) {
                    toast("Affiche le salon de l’appel pour accéder au son.");
                    return None;
                }
                let preview = self.preview_volume > 0;
                let choices: Vec<_> = sound_rows(&self.journal, view.index).flat_map(|(row, _, _)| {
                    sound_actions(preview).iter().map(move |action| {
                        let line = row + 1;
                        let label = match action {
                            SoundAction::Copy => format!("Copier le lien de la ligne {line}"),
                            SoundAction::SaveOriginal => format!("Enregistrer le son original de la ligne {line}"),
                            SoundAction::SaveWav => format!("Enregistrer le son de la ligne {line} en WAV"),
                            SoundAction::Preview => format!("Écouter le son de la ligne {line}"),
                        };
                        Choice { label, icon: None, danger: false }
                    })
                }).collect();
                if !choices.is_empty() {
                    view.pending = true;
                    return Some(ViewRequest::Sound {
                        request: SoundRequest { view: token, page: view.index, revision: self.journal.revision() },
                        preview, choices,
                    });
                }
            }
            _ => {}
        }
        None
    }

    fn finish_clear(&mut self, account: Option<u64>, request: ViewToken, accepted: bool) {
        let Some(view) = self.view.as_mut() else { return };
        if !view.pending || !request.matches(view.scope, view.first_tag, account, self.journal.room(account)) {
            return;
        }
        view.pending = false;
        if accepted && (request.scope.room.guild.is_some() || selected(request.scope.room)) {
            self.private.silence_existing();
            self.journal.clear_entries();
        }
    }

    fn finish_sound_choice(&mut self, request: SoundRequest, preview: bool, choice: Option<u32>) -> Option<(SoundTicket, Sound)> {
        let view = self.view.as_mut()?;
        if !view.pending || request.view != (ViewToken { scope: view.scope, first_tag: view.first_tag }) { return None; }
        view.pending = false;
        let (choice, action) = sound_choice(choice? as usize, preview);
        self.start_sound(request, choice, action)
    }

    fn start_sound(&mut self, request: SoundRequest, choice: usize, action: SoundAction) -> Option<(SoundTicket, Sound)> {
        let view = self.view.as_ref()?;
        if view.pending || !self.sound_enabled() || !self.blocked_ready() { return None; }
        let token = ViewToken { scope: view.scope, first_tag: view.first_tag };
        let scope = token.scope;
        let account = visible_sound_account(scope.room)?;
        let (sender, sound) = request.selection(token, Some(account), Some(scope.room), &self.journal, view.index, choice)?;
        if !self.allows_peer(account, scope.room, sender) || visible_sound_account(scope.room) != Some(account) {
            return None;
        }
        let guild = scope.room.guild?;
        let ticket = match action {
            SoundAction::Copy => {
                copy(&sound_url(sound));
                return None;
            }
            SoundAction::SaveOriginal | SoundAction::SaveWav => match new_save_ticket() {
                Ok(ticket) => SoundTicket::Save { handle: Rc::new(ticket), wav: action == SoundAction::SaveWav },
                Err(error) => {
                    report_sound_result(SoundResult::Save(error));
                    return None;
                }
            },
            SoundAction::Preview if self.preview_volume > 0 => match new_preview_ticket() {
                Ok(ticket) => SoundTicket::Preview { handle: Rc::new(ticket), volume: self.preview_volume },
                Err(error) => {
                    report_sound_result(SoundResult::Preview(error));
                    return None;
                }
            },
            SoundAction::Preview => return None,
        };
        let view = self.view.as_mut()?;
        view.pending = true;
        view.sound = Some(ActiveSound { sender, ticket: ticket.clone() });
        Some((ticket, Sound { account, guild, channel: scope.room.channel, sound_id: sound.get() }))
    }

    fn finish_sound(&mut self, ticket: &SoundTicket, result: SoundResult) {
        let Some(view) = &mut self.view else { return };
        if !view.sound.as_ref().is_some_and(|sound| sound.ticket.same(ticket)) { return; }
        view.cancel_sound();
        if visible_sound_account(view.scope.room) == Some(view.scope.account) {
            report_sound_result(result);
        }
    }

    fn dismiss(&mut self, tag: u32) {
        if self.view.as_ref().is_some_and(|view| {
            view.handle.surface() == Surface::Dialog && tag == view.first_tag + DIALOG
        }) {
            self.close_view();
        }
    }
}

fn report_sound_result(result: SoundResult) {
    match result {
        SoundResult::Save(SaveResult::Saved) => toast("Son enregistré."),
        SoundResult::Save(SaveResult::Exists) => toast("Un fichier porte déjà ce nom."),
        SoundResult::Save(SaveResult::InvalidLocation) => toast("Choisis un emplacement valide et conserve l’extension proposée."),
        SoundResult::Save(SaveResult::InvalidAudio) | SoundResult::Preview(PreviewResult::InvalidAudio) => {
            toast("Discord n’a pas fourni un fichier audio lisible.");
        }
        SoundResult::Save(SaveResult::Unavailable | SaveResult::Failed) => toast("Impossible d’enregistrer ce son."),
        SoundResult::Preview(PreviewResult::Unavailable | PreviewResult::Failed) => toast("Impossible de lire ce son."),
        SoundResult::Save(SaveResult::Cancelled | SaveResult::Stale)
        | SoundResult::Preview(PreviewResult::Played | PreviewResult::Cancelled | PreviewResult::Stale) => {}
    }
}

fn entry_label(entry: &Entry, compact: bool) -> String {
    let seconds = entry.elapsed_ms / 1_000;
    let time = if seconds < 60_000 { format!("{:02}:{:02}", seconds / 60, seconds % 60) } else { "999m+".to_owned() };
    let name = match &entry.name {
        Some(name) if compact => {
            let mut chars = name.chars();
            let mut short: String = chars.by_ref().take(11).collect();
            if let Some(last) = chars.next() {
                short.push(if chars.next().is_some() { '…' } else { last });
            }
            short
        }
        Some(name) => name.clone(),
        None => format!("Membre {:04}", entry.user % 10_000),
    };
    let action = match entry.action {
        Action::Joined => "Arrivée",
        Action::Left => "Départ",
        Action::MovedOut => "Changement de salon",
        Action::Muted(true) => "Micro coupé côté serveur",
        Action::Muted(false) => "Micro rétabli côté serveur",
        Action::Deafened(true) => "Son coupé côté serveur",
        Action::Deafened(false) => "Son rétabli côté serveur",
        Action::SelfMuted(true) => "Micro coupé côté client",
        Action::SelfMuted(false) => "Micro rétabli côté client",
        Action::SelfDeafened(true) => "Son coupé côté client",
        Action::SelfDeafened(false) => "Son rétabli côté client",
        Action::Video(true) => "Caméra lancée",
        Action::Video(false) => "Caméra arrêtée",
        Action::Stream(true) => "Partage lancé",
        Action::Stream(false) => "Partage arrêté",
        Action::Soundboard(_) => "Son du soundboard",
    };
    format!("{time} {name} · {action}")
}

fn history_notice(blocked_ready: bool, empty: bool) -> Option<&'static str> {
    if !blocked_ready {
        Some("Liste de blocage en cours de vérification ou indisponible.")
    } else {
        empty.then_some("Aucun événement confirmé")
    }
}

fn render_log(journal: &Journal, index: usize, first_tag: u32, blocked_ready: bool, sound_enabled: bool) -> Panel {
    let last = last_page(journal.entries().count());
    let mut subtitle = page_entries(journal, index).map(|entry| entry_label(entry, true)).collect::<Vec<_>>().join("\n");
    if let Some(notice) = history_notice(blocked_ready, subtitle.is_empty()) {
        if !subtitle.is_empty() { subtitle.push('\n'); }
        subtitle.push_str(notice);
    }
    let mut buttons = Vec::new();
    let button = |action, label: &str| PanelButton { tag: first_tag + action, label: label.to_owned(), icon: None, active: false };
    if index > 0 { buttons.push(button(RECENT, "Récent")); }
    if index < last { buttons.push(button(OLDER, "Ancien")); }
    if blocked_ready && sound_enabled && sound_rows(journal, index).next().is_some() {
        buttons.push(button(SOUNDS, "Sons"));
    }
    if journal.entries().next().is_some() { buttons.push(button(CLEAR, "Effacer")); }
    buttons.push(button(CLOSE, "Fermer"));
    Panel {
        image: None,
        title: format!("{LOG_TITLE} · {}/{}", index + 1, last + 1),
        subtitle,
        progress: None,
        buttons,
    }
}

fn current_account() -> Option<u64> {
    host::current_user().filter(|&id| id != 0)
}

fn field_id(payload: &Value, field: &str) -> Option<u64> {
    payload.get(field)?.unsigned().filter(|&id| id != 0)
}

impl BatchValue for Value {
    fn array_items(&self) -> Option<Vec<Self>> {
        (self.kind() == Kind::Array).then(|| self.items())
    }

    fn field(&self, key: &str) -> Option<Self> {
        self.get(key)
    }

    fn id(&self) -> Option<u64> {
        self.unsigned().filter(|&id| id != 0)
    }

    fn is_null(&self) -> bool {
        self.kind() == Kind::Null
    }

    fn is_false(&self) -> bool {
        self.boolean() == Some(false)
    }
}

fn device_tag(payload: &Value) -> Option<u64> {
    let value = payload.get("session_id")?.text()?;
    if value.is_empty() || value.len() > 128 || value.chars().any(char::is_control) { return None; }
    // Require a matching tag on READY and the local member's update before observing.
    // The WIT API does not guarantee both values are present or correspond on every build.
    let mut tag = DefaultHasher::new();
    value.hash(&mut tag);
    Some(tag.finish())
}

fn read_location(payload: &Value) -> Option<Location> {
    let guild = match payload.get("guild_id") {
        Some(value) if value.kind() != Kind::Null => Some(value.unsigned().filter(|&id| id != 0)?),
        _ => None,
    };
    let channel = payload.get("channel_id")?;
    if channel.kind() == Kind::Null { return Some(Location::Left(guild)); }
    Some(Location::Joined(Room { channel: channel.unsigned().filter(|&id| id != 0)?, guild }))
}

fn flag(payload: &Value, name: &str) -> Option<bool> {
    payload.get(name).and_then(|value| value.boolean())
}

fn read_self_mute(payload: &Value) -> SelfMuteFlags {
    SelfMuteFlags { muted: flag(payload, "self_mute"), deafened: flag(payload, "self_deaf") }
}

fn read_flags(payload: &Value) -> Flags {
    Flags {
        muted: flag(payload, "mute"),
        deafened: flag(payload, "deaf"),
        video: flag(payload, "self_video"),
        stream: flag(payload, "self_stream"),
        self_mute: read_self_mute(payload),
    }
}

fn member_name(payload: &Value) -> Option<String> {
    let member = payload.get("member")?;
    let text = |value: &Value, field| value.get(field).and_then(|text| text.text());
    let user = member.get("user");
    let raw = text(&member, "nick").or_else(|| {
        let user = user.as_ref()?;
        text(user, "global_name").or_else(|| text(user, "username"))
    })?;
    display_name(&raw)
}

fn display_name(raw: &str) -> Option<String> {
    let clean: String = raw.chars()
        .filter(|character| !character.is_control() && !matches!(*character,
            '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .take(64)
        .collect();
    (!clean.trim().is_empty()).then_some(clean)
}

fn observe_peer(
    journal: &mut Journal,
    room: Room,
    user: u64,
    location: Location,
    voice: &Value,
    now: u64,
    filters: Filters,
    individual: bool,
) {
    if !journal.observes(user, location) {
        return;
    }
    let (name, flags) = match location {
        Location::Joined(joined) if joined == room => (member_name(voice), read_flags(voice)),
        _ => (None, Flags::default()),
    };
    if individual && journal.roster_confirmed() {
        if !selected(room) || device_tag(voice).is_none() {
            journal.invalidate_roster();
        }
        journal.observe_individual(user, location, flags, name, now, filters);
    } else {
        journal.observe(user, location, flags, name, now, filters);
    }
}

fn selected(room: Room) -> bool {
    let place = current_place();
    room.matches_displayed(place.channel, place.guild)
}

fn visible_sound_account(room: Room) -> Option<u64> {
    let account = host::foreground_user().filter(|&id| id != 0)?;
    (room.guild.is_some() && selected(room) && host::foreground_user() == Some(account)).then_some(account)
}

fn observe_private_call(state: &mut State, account: u64, payload: &Payload, now: u64) {
    let event = payload.json();
    let active = state.journal.room(Some(account));
    if payload.event() != Event::CallCreate.name() {
        let channel = if payload.event() == Event::CallDelete.name() { private_call::channel(&event) }
            else { field_id(&event, "id") };
        let Some(room) = active.filter(|room| room.guild.is_none() && Some(room.channel) == channel) else { return };
        if payload.event() == Event::ChannelUpdate.name() {
            state.private.invalidate();
            state.journal.retain_people(|user| user == account);
        } else {
            state.journal.end_private_call(account, room.channel, now);
        }
        return;
    }
    let place = current_place();
    let (Some(channel), Some(filters)) = (place.channel, state.filters) else { return };
    if place.guild.is_some() { return; }
    let room = Room { channel, guild: None };
    if private_call::channel(&event) != Some(channel) || active.is_some_and(|active| active != room) { return; }
    let scope = Scope { account, room };
    let Some((snapshot, device)) = private_call::roster(&event, scope).and_then(|snapshot| {
        let device = device_tag(&snapshot.own)?;
        Some((snapshot, device))
    }) else {
        state.private.invalidate();
        state.journal.reset_private_observations();
        return;
    };
    if active.is_none() {
        state.journal.own_state(account, device, Location::Joined(room), now, filters.join_leave);
        state.journal.observe_own_mute(account, device, room, read_self_mute(&snapshot.own), now, filters);
    }
    if !state.journal.confirmed_device(account, room, device) { return; }
    let peers: Option<Vec<_>> = snapshot.peers.into_iter().map(|(user, voice)| Some(Peer {
        user, device: device_tag(&voice)?, location: Location::Joined(room), flags: read_flags(&voice),
    })).collect();
    let Some(peers) = peers else {
        state.private.invalidate();
        state.journal.reset_private_observations();
        return;
    };
    state.private.follow(Some(scope));
    state.queue_private(scope, Observation::Roster { device, peers });
}

fn observe_private_peer(state: &mut State, scope: Scope, user: u64, location: Location, voice: &Value, now: u64) {
    let inside = matches!(location, Location::Joined(joined) if joined == scope.room);
    let private = match location { Location::Joined(room) => room.guild.is_none(), Location::Left(guild) => guild.is_none() };
    if !private || !(state.journal.observes(user, location) || state.private.observes(user, scope.room)) {
        return;
    }
    if !selected(scope.room) {
        state.private.invalidate();
        state.journal.reset_private_observations();
        return;
    }
    let Some(device) = device_tag(voice) else {
        state.private.invalidate();
        state.journal.reset_private_observations();
        return;
    };
    let flags = if inside { read_flags(voice) } else { Flags::default() };
    state.private.follow(Some(scope));
    state.queue_private(scope, Observation::Peer { at: now, record: true, peer: Peer { user, device, location, flags } });
}

async fn load_private_recipients(scope: Scope) -> Option<BTreeMap<u64, Option<String>>> {
    let rows = sql(PRIVATE_SQL.to_owned(), vec![
        scope.account.to_string(), format!("{:020}:{:020}", 0, scope.room.channel), scope.room.channel.to_string(),
    ]).await.ok()?;
    private_call::recipients(scope, rows.rows.iter().map(|row| match row.as_slice() {
        [Cell::Text(kind), Cell::Text(id), Cell::Text(name)] => Some((kind.as_str(), id.as_str(), Some(name.as_str()))),
        [Cell::Text(kind), Cell::Text(id), Cell::Null] => Some((kind.as_str(), id.as_str(), None)),
        _ => None,
    }), display_name)
}

fn observe_guild_roster(state: &mut State, account: u64, payload: &Payload) {
    let guild = payload.json();
    let active_room = state.journal.room(Some(account));
    if payload.event() == Event::GuildDelete.name() {
        if active_room.and_then(|room| room.guild).is_some_and(|id| field_id(&guild, "id") == Some(id)) {
            state.journal.invalidate_roster();
        }
        return;
    }
    let Some(guild_id) = field_id(&guild, "id") else { return };
    if active_room.is_some_and(|active| active.guild != Some(guild_id)) { return; }
    let place = current_place();
    let (Some(channel), Some(filters)) = (place.channel, state.filters) else { return };
    let room = Room { channel, guild: Some(guild_id) };
    // Stock desktop supplies the displayed channel without a guild. The complete guild
    // snapshot still needs our own matching voice session in that exact channel.
    if !room.matches_displayed(place.channel, place.guild) { return; }
    if active_room.is_some_and(|active| active != room) || !state.blocked_ready() {
        state.journal.invalidate_roster();
        return;
    }
    let (own, peers) = match read_guild_roster(guild, room, account) {
        GuildRoster::Outside => return,
        GuildRoster::Uncertain => {
            state.journal.invalidate_roster();
            return;
        }
        GuildRoster::Complete { own, peers } => (own, peers),
    };
    let Some(device) = device_tag(&own) else {
        state.journal.invalidate_roster();
        return;
    };
    if peers.iter().any(|(_, row)| device_tag(row).is_none()) {
        state.journal.invalidate_roster();
        return;
    }
    if active_room.is_none() {
        let now = host::now();
        state.journal.own_state(account, device, Location::Joined(room), now, filters.join_leave);
        state.journal.observe_own_mute(account, device, room, read_self_mute(&own), now, filters);
        if state.journal.room(Some(account)) != Some(room) {
            return;
        }
    }
    let occupants: Vec<_> = peers.into_iter()
        .filter(|(peer, _)| state.allows_peer(account, room, *peer))
        .map(|(peer, row)| (peer, read_flags(&row), member_name(&row)))
        .collect();
    state.journal.seed_roster(account, room, device, occupants.into_iter());
}

fn observe_batch(
    state: &mut State,
    account: u64,
    room: Room,
    payload: &Payload,
    now: u64,
    filters: Filters,
) {
    let Some(batch) = read_batch(payload.json(), room) else {
        state.journal.invalidate_roster();
        return;
    };
    let rows = batch.rows;
    if state.journal.roster_confirmed() {
        let mut seen = BTreeSet::new();
        if !batch.proven || !selected(room)
            || rows.iter().any(|row| !seen.insert(row.user) || device_tag(&row.value).is_none())
        {
            state.journal.invalidate_roster();
        }
    }
    // Apply a verified local exit first, before accepting any peer rows in the same batch.
    for row in rows.iter().filter(|row| row.user == account) {
        if let Some(device) = device_tag(&row.value)
            && state.journal.end_on_batch_transition(account, device, row.location, now)
        {
            return;
        }
    }
    for row in rows.iter().filter(|row| row.user != account) {
        if state.allows_peer(account, room, row.user) {
            observe_peer(&mut state.journal, room, row.user, row.location, &row.value, now, filters, false);
        }
    }
}

async fn load_blocked(account: u64) -> Option<BTreeSet<u64>> {
    let rows = sql(BLOCKED_SQL.to_owned(), vec![account.to_string()]).await.ok()?;
    decode_rows(account, rows.rows.iter().map(|row| match row.as_slice() {
        [Cell::Text(kind), Cell::Text(id)] => Some((kind.as_str(), id.as_str())),
        _ => None,
    }))
}

async fn load_avatars(scope: Scope, users: BTreeSet<u64>) -> BTreeMap<u64, String> {
    fn hash(cell: &Cell) -> Option<&str> {
        match cell {
            Cell::Text(value) => Some(value),
            _ => None,
        }
    }

    let guild = scope.room.guild;
    let mut args = vec![scope.account.to_string(), guild.map(|id| id.to_string()).unwrap_or_default()];
    args.extend(users.iter().take(EVENTS_PER_PAGE).map(u64::to_string));
    args.resize(2 + EVENTS_PER_PAGE, String::new());
    let Ok(result) = sql(include_str!("avatars.sql").to_owned(), args).await else { return BTreeMap::new() };
    result.rows.iter().take(EVENTS_PER_PAGE).filter_map(|row| {
        let [Cell::Text(id), member_avatar, user_avatar] = row.as_slice() else { return None };
        let user: u64 = id.parse().ok()?;
        if !users.contains(&user) { return None; }
        avatar::url(guild, user, hash(member_avatar), hash(user_avatar)).map(|url| (user, url))
    }).collect()
}

fn update(change: impl FnOnce(&mut State, Option<u64>)) {
    let account = current_account();
    STATE.with_borrow_mut(|state| {
        state.journal.set_account(account);
        change(state, account);
        state.refresh(account);
    });
}

fn open_log(channel: Option<u64>, surface: Surface) {
    update(|state, account| {
        let Some((account, room)) = account.zip(state.journal.room(account)) else {
            if surface == Surface::Dialog {
                toast("Aucun appel vocal confirmé pour le compte actif.");
            }
            return;
        };
        if room.guild.is_none() && !selected(room) {
            if surface == Surface::Dialog { toast("Affiche l’appel privé pour ouvrir son journal."); }
            return;
        }
        if channel.is_none_or(|channel| channel == room.channel)
            && state.open(Scope { account, room }, surface).is_err()
        {
            toast("Impossible d’afficher le journal vocal sur cette version de Sunbird.");
        }
    });
}

struct MidnightcordVoiceChannelLog;

#[sunbird_sdk::plugin(
    platform: "windows-x86_64",
    grants: [gateway, soundboard_save, soundboard_preview],
    enabled: false,
    description: "Journal des changements observés pendant ton appel vocal",
    author: "Midnightcord, port de VoiceChannelLog par Sqaaakoi, thororen et contributeurs",
    min_sunbird: "2026.12.16.1509",
    version: "0.1.6",
)]
impl Plugin for MidnightcordVoiceChannelLog {
    async fn init() -> Result<(), String> {
        define_settings();
        let scope = Filter { channel: None, guild: None, author: None };
        let mut subscriptions = vec![
            subscribe(READY, Event::Ready.name(), scope)?,
            subscribe(VOICE, Event::VoiceStateUpdate.name(), scope)?,
        ];
        subscriptions.extend([Event::RelationshipAdd, Event::RelationshipUpdate, Event::RelationshipRemove]
            .into_iter().filter_map(|event| subscribe(RELATIONSHIP_CHANGE, event.name(), scope).ok()));
        let relationship_events = subscriptions.len() == 5;
        subscriptions.extend([Event::GuildCreate, Event::GuildDelete]
            .into_iter().filter_map(|event| subscribe(GUILD_ROSTER, event.name(), scope).ok()));
        subscriptions.extend([Event::CallCreate, Event::CallDelete, Event::ChannelUpdate, Event::ChannelDelete]
            .into_iter().filter_map(|event| subscribe(PRIVATE_CALL, event.name(), scope).ok()));
        let action = MenuAction {
            row: Choice { label: LOG_TITLE.to_owned(), icon: None, danger: false },
            priority: 0,
            conditional: true,
            children: Vec::new(),
        };
        update(|state, account| {
            state.subscriptions = subscriptions;
            state.relationship_events = relationship_events;
            state.menu = add_menu_action(MENU, MenuTarget::Channel, &action).ok();
            state.load_options(account);
        });
        Ok(())
    }

    async fn setting_changed(_key: String, _value: SettingValue) {
        update(State::load_options);
    }

    async fn setting_pressed(key: String) {
        if key == OPEN_KEY {
            open_log(None, Surface::Dialog);
        }
    }

    async fn gateway_event(tag: u32, payload: &Payload) {
        update(|state, account| {
            let Some(account) = account else { return };
            if tag == READY {
                let ready = payload.json();
                if ready.get("user").and_then(|user| field_id(&user, "id")) == Some(account)
                    && let Some(device) = device_tag(&ready)
                {
                    state.journal.ready(account, device);
                }
            } else if tag == VOICE {
                let voice = payload.json();
                let (Some(user), Some(location)) = (field_id(&voice, "user_id"), read_location(&voice)) else {
                    state.journal.invalidate_roster();
                    return;
                };
                let now = host::now();
                if user == account {
                    if let Some(device) = device_tag(&voice) {
                        let record_arrival = state.filters.is_some_and(|filters| filters.join_leave);
                        state.journal.own_state(account, device, location, now, record_arrival);
                        if let (Location::Joined(room), Some(filters)) = (location, state.filters) {
                            state.journal.observe_own_mute(account, device, room, read_self_mute(&voice), now, filters);
                        }
                    }
                } else if let (Some(room), Some(filters)) = (state.journal.room(Some(account)), state.filters) {
                    if room.guild.is_none() {
                        observe_private_peer(state, Scope { account, room }, user, location, &voice, now);
                    } else if state.allows_peer(account, room, user) {
                        observe_peer(&mut state.journal, room, user, location, &voice, now, filters, true);
                    }
                }
            } else if tag == RELATIONSHIP_CHANGE && state.ignore_blocked && state.journal.room(Some(account)).is_some() {
                state.journal.invalidate_roster();
                let relation = payload.json();
                let user = field_id(&relation, "id").filter(|&user| user != account);
                let kind = relation.get("type").and_then(|kind| kind.unsigned());
                let possible_block = payload.event() != Event::RelationshipRemove.name()
                    && kind.is_none_or(|kind| kind == 2);
                if let Some(ticket) = state.blocked.changed(possible_block, user) {
                    host::defer(READ_BLOCKED, ticket);
                }
                if possible_block {
                    if let Some(user) = user.filter(|_| state.blocked_ready()) {
                        state.journal.retain_people(|person| person != user);
                    } else {
                        state.journal.retain_people(|person| person == account);
                    }
                }
            } else if tag == GUILD_ROSTER {
                observe_guild_roster(state, account, payload);
            } else if tag == PRIVATE_CALL {
                observe_private_call(state, account, payload, host::now());
            } else if let (Some(room), Some(filters)) = (state.journal.room(Some(account)), state.filters) {
                if state.voice_batch.owns(tag, account, room) && payload.event() == Event::VoiceStateUpdateBatch.name() {
                    observe_batch(state, account, room, payload, host::now(), filters);
                } else if state.soundboard.owns(tag, account, room) && payload.event() == EFFECT_EVENT {
                    let effect = payload.json();
                    if let Some((user, sound)) = soundboard_event(
                        room,
                        field_id(&effect, "guild_id"),
                        field_id(&effect, "channel_id"),
                        field_id(&effect, "user_id"),
                        field_id(&effect, "sound_id"),
                    ) && state.allows_peer(account, room, user) {
                        let sound = (visible_sound_account(room) == Some(account)).then_some(sound);
                        state.journal.soundboard(account, room, user, sound, host::now(), filters);
                    }
                }
            }
        });
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag == READ_AVATARS {
            let Some((scope, users)) = STATE.with_borrow(|state| state.avatar_request(current_account(), ticket)) else { return };
            let avatars = load_avatars(scope, users).await;
            update(|state, account| state.finish_avatars(account, ticket, avatars));
            return;
        }
        if tag == READ_PRIVATE {
            let Some((scope, count)) = STATE.with_borrow(|state| state.private.begin(ticket)) else { return };
            if current_account() != Some(scope.account) || !selected(scope.room) {
                update(|state, _| {
                    if state.private.request(ticket) == Some(scope) {
                        state.private.invalidate();
                        state.journal.reset_private_observations();
                    }
                });
                return;
            }
            let recipients = load_private_recipients(scope).await;
            update(|state, account| {
                let Some((events, next)) = state.private.finish(scope, ticket, count) else { return };
                if account != Some(scope.account) || state.journal.room(account) != Some(scope.room) || !selected(scope.room) {
                    state.private.invalidate();
                    state.journal.reset_private_observations();
                    return;
                }
                match (recipients, state.filters) {
                    (Some(recipients), Some(filters)) => {
                        let ignore_blocked = state.ignore_blocked;
                        let blocked = &state.blocked;
                        let ready = !ignore_blocked || blocked.available();
                        private_call::apply(&mut state.journal, scope, events, recipients, filters, ready,
                            |peer| !ignore_blocked || blocked.allows(scope, peer));
                    }
                    (None, _) => state.journal.retain_people(|user| user == scope.account),
                    _ => {}
                }
                if let Some(ticket) = next { host::defer(READ_PRIVATE, ticket); }
            });
            return;
        }
        if tag != READ_BLOCKED { return; }
        let Some(scope) = STATE.with_borrow(|state| state.blocked.request(ticket)) else { return };
        if current_account() != Some(scope.account) { return; }
        let blocked = load_blocked(scope.account).await;
        update(|state, account| {
            if account != Some(scope.account) || state.journal.room(account) != Some(scope.room)
                || state.blocked.request(ticket) != Some(scope)
            {
                return;
            }
            if let Some(next) = state.blocked.complete(scope, ticket, blocked) {
                host::defer(READ_BLOCKED, next);
            } else {
                let filter = &state.blocked;
                state.journal.retain_people(|user| filter.allows(scope, user));
            }
        });
    }

    fn menu_action_visible(tag: u32, target: MenuTarget, channel: u64) -> bool {
        tag == MENU && matches!(target, MenuTarget::Channel)
            && STATE.with_borrow(|state| state.journal.room(current_account()).is_some_and(|room| room.channel == channel))
    }

    async fn menu_action(tag: u32, child: Option<u32>, target: MenuTarget, channel: u64) {
        if tag == MENU && child.is_none() && matches!(target, MenuTarget::Channel) {
            open_log(Some(channel), Surface::Panel);
        }
    }

    async fn ui_event(tag: u32, event: UiEvent, _place: Place) {
        match event {
            UiEvent::Press if tag == HEADER => open_log(None, Surface::Panel),
            UiEvent::Press if tag >= FIRST_PANEL_TAG => {
                let mut request = None;
                update(|state, account| request = state.view_press(account, tag));
                let operation = match request {
                    Some(ViewRequest::Clear(request)) => {
                        let accepted = choose(
                            Some(CLEAR_TITLE.to_owned()),
                            Some("Effacer les événements de cet appel ? Le journal continuera à suivre les prochains changements.".to_owned()),
                            vec![
                                Choice { label: "Effacer".to_owned(), icon: None, danger: true },
                                Choice { label: "Annuler".to_owned(), icon: None, danger: false },
                            ],
                        ).await == Some(0);
                        update(|state, account| state.finish_clear(account, request, accepted));
                        None
                    }
                    Some(ViewRequest::Sound { request, preview, choices }) => {
                        let choice = choose(Some(SOUND_TITLE.to_owned()), None, choices).await;
                        let mut operation = None;
                        update(|state, _| operation = state.finish_sound_choice(request, preview, choice));
                        operation
                    }
                    Some(ViewRequest::StartSound(ticket, sound)) => Some((ticket, sound)),
                    None => None,
                };
                if let Some((ticket, sound)) = operation {
                    let result = ticket.run(sound).await;
                    update(|state, _| state.finish_sound(&ticket, result));
                }
            }
            UiEvent::Dismissed if tag >= FIRST_PANEL_TAG => update(|state, _| state.dismiss(tag)),
            _ => {}
        }
    }

    async fn account_switched(_user: u64) {
        update(|state, _| state.journal.set_account(None));
    }
}
