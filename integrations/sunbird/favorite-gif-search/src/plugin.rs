/*
 * Midnightcord port of FavoriteGifSearch by Aria.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::{
    folders::{Error as FolderError, Folder, FolderImportPlan, Folders, ImportedFolder,
        MAX_GIFS, MAX_IMPORT_BYTES, Selection, SortBy, read_import},
    picker::{Destination, FIRST_ROW, GifActionDestination, MAX_RESULT_ROWS, NEXT, PREVIOUS,
        ResultTags, SearchRefresh, Shortcut, TAGS_PER_PAGE, page_delta},
    search::{self, ExportError, Gif, LibraryError, Mode, Scope},
    timestamp::current_civil_time,
};
use exports::sunbird::plugin::ui_handler::Event;
use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use sunbird::plugin::{
    discord::{FavoritesError, favorite_gifs},
    host::{current_user, defer, local_offset, now, sleep},
    settings::{Choice, Kind, Select, Spec, SwitchSpec, Value, define, get},
    storage,
    types::{Icon, Place},
    ui::{
        Align, Button, ButtonStyle, Choice as MenuChoice, Component, GifAction, Image, Input,
        InputStyle, Mounted, Node, PickedGif, Scroll, Space, Stack, Text, TextStyle, Toggle, UiError,
        add_gif_action, choose, copy, current_place, insert_composer, mount, open_page, open_url, toast,
    },
};
use sunbird_sdk::Slot;

const TITLE: &str = "GIF favoris Discord";
const PICKER_BUTTON: &str = "favoriteGifSearchPicker";
const PICKER_FOLDERS_BUTTON: &str = "favoriteGifSearchPickerFolders";
const PICKER_FOLDER_ACTION: &str = "favoriteGifSearchFolderMenu";
const PICKER_SAVE_ACTION: &str = "favoriteGifSearchSaveLocalMenu";
const PICKER_COPY_ACTION: &str = "favoriteGifSearchCopyLinkMenu";
const OPEN_BUTTON: &str = "favoriteGifSearchOpen";
const FOLDERS_BUTTON: &str = "favoriteGifSearchFolders";
const EXPORT_BUTTON: &str = "favoriteGifSearchExport";
const RESET_BUTTON: &str = "favoriteGifSearchResetFolders";
const MODE: &str = "favoriteGifSearchOption";
const PREVIEWS: &str = "favoriteGifSearchPreviewResults";
const LIVE_SEARCH: &str = "favoriteGifSearchLive";
const INSERT_ON_CLICK: &str = "favoriteGifSearchInsertOnClick";
const FOLDER_SORT: &str = "favoriteGifSearchFolderSort";
const FOLDER_DESCENDING: &str = "favoriteGifSearchFolderDescending";
const REFRESH_RESULTS: u32 = 1;
const SEARCH_DELAY_MS: u32 = 160;
const SEARCH: u32 = 1;
const BACK: u32 = 4;
const INSERT: u32 = 5;
const COPY: u32 = 6;
const OPEN_PREVIEW: u32 = 7;
const FOLDERS: u32 = 14;
const ARRANGE: u32 = 15;
const CREATE: u32 = 16;
const NAME: u32 = 17;
const RENAME: u32 = 18;
const DELETE: u32 = 19;
const CONFIRM_DELETE: u32 = 20;
const EXPORT: u32 = 21;
const SHOW_ALL: u32 = 22;
const FIRST_FOLDER: u32 = 23;
const SEARCH_NOW: u32 = 29;
const SAVE_NAME: u32 = 30;
const EDIT_SELECTION: u32 = 31;
const SAVE_SELECTION: u32 = 32;
const FILTER_SELECTION: u32 = 33;
const OPEN_IMPORT: u32 = 34;
const IMPORT_INPUT: u32 = 35;
const READ_IMPORT: u32 = 36;
const IMPORT_ALL: u32 = 37;
const SAVE_IMPORT: u32 = 38;
const MOVE: u32 = 39;
const SAVE_MOVE: u32 = 40;
const OPEN_BACKUP: u32 = 41;
const COPY_BACKUP: u32 = 42;
const SAVE_ARRANGEMENT: u32 = 43;
const COPY_FAVORITES: u32 = 44;
const OPEN_FOLDER_INFO: u32 = 45;
const REFRESH_FOLDER_INFO: u32 = 46;
const REMOVE_MISSING: u32 = 47;
const OPEN_RESET: u32 = 48;
const CONFIRM_RESET: u32 = 49;
const TOGGLE_INSERT_ON_CLICK: u32 = 50;
const CREATE_WITH_GIFS: u32 = 51;
const OPEN_REMOVE_SAVED: u32 = 52;
const CONFIRM_REMOVE_SAVED: u32 = 53;
const FAVORITES_WRITE_ERROR: &str = "Impossible de vérifier les GIF favoris avant de modifier le dossier.";
const FOLDERS_PER_PAGE: usize = 6;
const MAX_DRAFT_BYTES: usize = 480;
const IMAGE_PAGE_SIZE: usize = 4;
const TEXT_PAGE_SIZE: usize = MAX_RESULT_ROWS;

struct Page {
    tag: u32,
    _mount: Mounted,
    root: Node,
    results: Option<RenderedResults>,
    refresh: SearchRefresh,
}

struct RenderedResults {
    tags: ResultTags,
    node: Node,
    valid: bool,
}

enum OpenView<'a> {
    Results,
    Folders,
    PickerFavorite(&'a str),
    PickerSave(Gif),
}

struct PickerGifAction {
    shortcut: Shortcut<GifActionDestination>,
    _action: GifAction,
}

struct PickerButton {
    shortcut: Shortcut<Destination>,
    _mount: Mounted,
    _node: Node,
}

struct Browser {
    scope: Scope,
    library_available: bool,
    collection: Vec<Gif>,
    native_count: usize,
    matches: Vec<usize>,
    term: String,
    search_draft: Option<String>,
    name_draft: Option<String>,
    mode: Mode,
    previews: bool,
    live_search: bool,
    insert_on_click: bool,
    offset: usize,
    selection: Option<usize>,
    folders: Option<Folders>,
    folder_sort: SortBy,
    folder_descending: bool,
    folder: Option<usize>,
    management: Option<FolderPage>,
    editor: Option<Editor>,
    pending_folders: BTreeSet<usize>,
    pending_gif: Option<Gif>,
    import: Option<FolderImport>,
    page: Option<Page>,
}

#[derive(Clone, Copy)]
enum FolderPage {
    List(usize),
    AddFavorite { gif: usize, offset: usize },
    SaveLocal(usize),
    NameLocal(usize),
    RemoveLocal(usize),
    Move { gif: usize, offset: usize },
    MoveConfirm { gif: usize, offset: usize, target: usize },
    Name { rename: Option<usize>, gif: Option<usize> },
    CreateSelection(usize),
    Delete(usize),
    Information(usize),
    ConfirmMissingRemoval { offset: usize, entry: usize },
    ImportPaste,
    ImportChoose(usize),
    ImportConfirm(usize),
    Backup(usize),
    Reset(Option<usize>),
}

struct Editor {
    selection: Selection,
    creation_page: Option<usize>,
}

#[derive(Default)]
struct FolderImport {
    draft: Option<String>,
    folders: Vec<ImportedFolder>,
    plan: Option<FolderImportPlan>,
}

thread_local! {
    static NEXT_TAG: Cell<u32> = const { Cell::new(TAGS_PER_PAGE) };
    static PICKER: RefCell<Vec<PickerButton>> = const { RefCell::new(Vec::new()) };
    static PICKER_ACTIONS: RefCell<Vec<PickerGifAction>> = const { RefCell::new(Vec::new()) };
    static LOADING: RefCell<Option<Page>> = const { RefCell::new(None) };
    static BROWSER: RefCell<Option<Browser>> = const { RefCell::new(None) };
    static EXPORTING: Cell<Option<u32>> = const { Cell::new(None) };
    static FOLDER_WRITE: Cell<Option<u32>> = const { Cell::new(None) };
}

fn next_tag() -> Option<u32> {
    let tag = NEXT_TAG.get();
    NEXT_TAG.set(tag.checked_add(TAGS_PER_PAGE)?);
    Some(tag)
}

fn scope_for(place: Place) -> Option<Scope> {
    Scope::new(current_user(), place.channel, place.guild)
}

fn active_scope() -> Option<Scope> { scope_for(current_place()) }

fn folder_key(account: u64) -> String { format!("favorite-gif-folders:v1:{account}") }

fn read_folders(account: u64) -> Option<Folders> {
    let Some(raw) = storage::get(&folder_key(account)) else { return Some(Folders::default()); };
    Folders::read(&raw).ok()
}

fn search_mode() -> Mode {
    match get(MODE) {
        Value::Text(value) => Mode::from_setting(&value),
        _ => Mode::default(),
    }
}

fn button(tag: u32, label: &str, icon: Option<Icon>, style: ButtonStyle) -> Result<Node, UiError> {
    Node::create(tag, &Component::Button(Button { label: label.to_owned(), icon, style, active: false, disabled: false }))
}

fn picker_buttons() {
    PICKER.take();
    let account = current_user().filter(|&id| id != 0);
    let buttons = [
        (
            PICKER_BUTTON, "Rechercher dans les GIF favoris", Some(Icon::Mana("MagnifyingGlass".to_owned())),
            ButtonStyle::Icon, Destination::Search,
        ),
        (
            PICKER_FOLDERS_BUTTON, "Mes dossiers GIF", None,
            ButtonStyle::Secondary, Destination::Folders,
        ),
    ];
    let mut mounted = Vec::new();
    for (setting, label, icon, style, destination) in buttons {
        if matches!(get(setting), Value::Switch(false)) { continue; }
        let Some(tag) = next_tag() else { break; };
        let Ok(node) = button(tag, label, icon, style) else { continue; };
        if let Ok(placement) = mount(Slot::GifPicker.name(), &node) {
            mounted.push(PickerButton {
                shortcut: Shortcut { tag, account, destination }, _mount: placement, _node: node,
            });
        }
    }
    PICKER.set(mounted);
}

fn picker_gif_actions() {
    PICKER_ACTIONS.take();
    let Some(account) = current_user().filter(|&id| id != 0) else { return; };
    let actions = [
        (PICKER_FOLDER_ACTION, true, "Organiser ce favori GIF", Some(Icon::Mana("Gif".to_owned())), GifActionDestination::Arrange),
        (PICKER_SAVE_ACTION, true, "Enregistrer dans un dossier GIF", Some(Icon::Mana("Gif".to_owned())), GifActionDestination::SaveLocal),
        (PICKER_COPY_ACTION, false, "Copier le lien du GIF", None, GifActionDestination::CopyLink),
    ];
    let mut registered = Vec::new();
    for (setting, default, label, icon, destination) in actions {
        let enabled = match get(setting) {
            Value::Switch(value) => value,
            _ => default,
        };
        if !enabled { continue; }
        let Some(tag) = next_tag() else { break; };
        let row = MenuChoice { label: label.to_owned(), icon, danger: false };
        if let Ok(action) = add_gif_action(tag, &row) {
            registered.push(PickerGifAction {
                shortcut: Shortcut { tag, account: Some(account), destination },
                _action: action,
            });
        }
    }
    PICKER_ACTIONS.set(registered);
}

fn label(text: &str, style: TextStyle) -> Result<Node, UiError> {
    Node::create(0, &Component::Text(Text { value: text.to_owned(), style, color: None }))
}

fn date_text(value: Option<u64>) -> Option<String> {
    let value = value?;
    if let Some(local) = local_offset(value).and_then(|offset| current_civil_time(value, offset)) {
        return Some(local.to_string());
    }
    current_civil_time(value, 0).map(|date| format!("{date} UTC"))
}

fn column(tag: u32) -> Result<Node, UiError> {
    Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))
}

fn add_button(root: &Node, tag: u32, text: &str) -> Result<(), UiError> {
    root.insert(&button(tag, text, None, ButtonStyle::Secondary)?, None);
    Ok(())
}

fn add_image(root: &Node, gif: &Gif, width: u32, height: u32) -> bool {
    // The host can independently refuse this preview's domain. A text result
    // remains usable without the image grant.
    if let Some(image) = gif.thumbnail(width, height)
        && let Ok(node) = Node::create(0, &Component::Image(Image {
            url: image.url.to_owned(), width: image.width, height: image.height,
        }))
    {
        root.insert(&node, None);
        true
    } else {
        false
    }
}

fn open(root: Node, title: &str, tag: u32) -> Result<Page, UiError> {
    let placement = open_page(title, &root)?;
    Ok(Page { tag, _mount: placement, root, results: None, refresh: SearchRefresh::default() })
}

impl Browser {
    fn new(scope: Scope, collection: Vec<Gif>, library_available: bool, folders: Option<Folders>) -> Self {
        let mode = search_mode();
        let matches = search::results(&collection, "", mode);
        Self {
            scope, library_available, native_count: collection.len(), collection, matches,
            term: String::new(), search_draft: Some(String::new()), name_draft: None,
            mode, previews: !matches!(get(PREVIEWS), Value::Switch(false)),
            live_search: !matches!(get(LIVE_SEARCH), Value::Switch(false)),
            insert_on_click: matches!(get(INSERT_ON_CLICK), Value::Switch(true)),
            folder_sort: match get(FOLDER_SORT) {
                Value::Text(value) => SortBy::from_setting(&value),
                _ => SortBy::default(),
            },
            folder_descending: matches!(get(FOLDER_DESCENDING), Value::Switch(true)),
            offset: 0, selection: None, folders, folder: None,
            management: None, editor: None, pending_folders: BTreeSet::new(), pending_gif: None, import: None, page: None,
        }
    }

    fn page_size(&self) -> usize { if self.previews { IMAGE_PAGE_SIZE } else { TEXT_PAGE_SIZE } }

    fn selected_folder(&self) -> Option<&Folder> {
        self.folder.and_then(|index| self.folders.as_ref()?.0.get(index))
    }

    fn ordered_folders(&self) -> impl Iterator<Item = (usize, &Folder)> + '_ {
        self.folders.iter().flat_map(|folders| {
            folders.sorted_indices(self.folder_sort, self.folder_descending).into_iter()
                .map(|index| (index, &folders.0[index]))
        })
    }

    fn move_targets(&self) -> impl Iterator<Item = (usize, &Folder)> + '_ {
        self.ordered_folders()
            .filter(|(index, _)| Some(*index) != self.folder)
    }

    fn can_move(&self, index: usize) -> bool {
        let Some(gif) = self.collection.get(index) else { return false; };
        self.selected_folder().is_some_and(|folder| {
            if index < self.native_count { folder.urls.iter().any(|url| url == gif.url()) }
            else { folder.is_saved(gif.url()) }
        })
            && self.move_targets().next().is_some()
    }

    fn find_results(&self, term: &str) -> Vec<usize> {
        let mut matches = search::results(&self.collection, term, self.mode);
        if let Some(folder) = self.selected_folder() { folder.visible_results(&self.collection, &mut matches); }
        matches
    }

    fn refresh_results(&mut self) {
        self.collection.truncate(self.native_count);
        if let Some(folder) = self.folder.and_then(|index| self.folders.as_ref()?.0.get(index)) {
            folder.append_saved(&mut self.collection);
        }
        self.matches = self.find_results(&self.term);
        self.offset = 0;
        self.selection = None;
    }

    fn reset_search(&mut self) {
        self.term.clear();
        self.search_draft = Some(String::new());
        self.refresh_results();
    }

    fn replace_favorites(&mut self, favorites: Vec<Gif>) {
        self.library_available = true;
        self.native_count = favorites.len();
        self.collection = favorites;
    }

    fn native_favorites(&self) -> &[Gif] { &self.collection[..self.native_count] }

    fn update_folder_information(&mut self, favorites: Vec<Gif>, offset: usize) {
        self.replace_favorites(favorites);
        self.refresh_results();
        if let Some(folder) = self.selected_folder() {
            let count = folder.missing_indices(&self.collection).len();
            let last = (count.saturating_sub(1) / FOLDERS_PER_PAGE) * FOLDERS_PER_PAGE;
            self.management = Some(FolderPage::Information(offset.min(last)));
        }
    }

    fn begin_folder_name(&mut self, rename: Option<usize>, gif: Option<usize>) {
        let current_name = rename.and_then(|index| self.folders.as_ref()?.0.get(index))
            .map_or_else(String::new, |folder| folder.name.clone());
        self.name_draft = Some(current_name);
        self.management = Some(FolderPage::Name { rename, gif });
    }

    fn folder_changed(&mut self, fresh: Option<Folders>) {
        self.folders = fresh;
        self.folder = None;
        self.management = Some(FolderPage::List(0));
        self.refresh_results();
    }

    fn save_picked(&mut self, mut target: Option<usize>, name: &str) -> bool {
        let Some(gif) = self.pending_gif.clone() else { return false; };
        let time = now();
        if !self.save_folders(|folders| match target {
            Some(index) => folders.save_gif(index, gif, time),
            None => folders.create_with_gif(name, gif, time).map(|index| target = Some(index)),
        }) {
            if matches!(self.management, Some(FolderPage::List(_))) {
                self.management = Some(FolderPage::SaveLocal(0));
                return true;
            }
            return false;
        }
        self.pending_gif = None;
        self.name_draft = None;
        self.folder = target;
        self.management = None;
        self.reset_search();
        toast("GIF enregistré dans le dossier sur cet appareil.");
        true
    }

    fn save_folders(&mut self, change: impl FnOnce(&mut Folders) -> Result<(), FolderError>) -> bool {
        let owner = self.scope.account();
        let fresh = read_folders(owner);
        if fresh != self.folders {
            self.folder_changed(fresh);
            toast("Les dossiers GIF ont changé. Vérifie la liste.");
            return false;
        }
        let Some(mut updated) = fresh else {
            toast("Impossible de relire les dossiers GIF de ce compte.");
            return false;
        };
        let data = match change(&mut updated).and_then(|_| updated.to_storage()) {
            Ok(data) => data,
            Err(error) => {
                toast(error.label());
                return false;
            }
        };
        if active_scope() != Some(self.scope) { return false; }
        if storage::set(&folder_key(owner), &data).is_err() {
            toast("Impossible d’enregistrer les dossiers GIF de ce compte.");
            return false;
        }
        self.folders = Some(updated);
        true
    }

    fn preview_import(&mut self, offset: usize, index: Option<usize>) -> bool {
        let Some(folders) = self.folders.as_ref() else { return false; };
        let Some(import) = self.import.as_mut() else { return false; };
        let rows = match index {
            Some(index) => match import.folders.get(index) {
                Some(folder) => std::slice::from_ref(folder),
                None => return false,
            },
            None => &import.folders,
        };
        match folders.plan_import(rows) {
            Ok(plan) => {
                import.plan = Some(plan);
                self.management = Some(FolderPage::ImportConfirm(offset));
                true
            }
            Err(error) => {
                if index.is_none() && error == FolderError::Full {
                    toast("Ces dossiers ne tiennent pas tous sur cet appareil. Sélectionne un dossier à importer.");
                } else { toast(error.label()); }
                false
            }
        }
    }

    fn save_import(&mut self, offset: usize) -> bool {
        let Some(plan) = self.import.as_mut().and_then(|import| import.plan.take()) else { return false; };
        let first = plan.first;
        let count = plan.after.0.len() - first;
        let saved = self.save_folders(|folders| { *folders = plan.after; Ok(()) });
        if saved {
            self.import = None;
            self.folder = (count == 1).then_some(first);
            let position = self.ordered_folders().position(|(index, _)| index == first).unwrap_or_default();
            self.management = if count == 1 { None } else { Some(FolderPage::List((position / FOLDERS_PER_PAGE) * FOLDERS_PER_PAGE)) };
            self.reset_search();
            toast(&if count == 1 { "Dossier GIF importé.".to_owned() } else { format!("{count} dossiers GIF importés.") });
        } else if matches!(self.management, Some(FolderPage::ImportConfirm(_))) {
            self.management = Some(FolderPage::ImportChoose(offset));
        } else {
            self.import = None;
        }
        true
    }

    fn results_page(&self, tag: u32) -> Result<Page, UiError> {
        let root = column(tag)?;
        let placeholder = if self.selected_folder().is_some() { "Rechercher dans le dossier…" } else { "Rechercher dans les favoris…" };
        root.insert(&Node::create(tag + SEARCH, &Component::Input(Input {
            initial: self.search_draft.clone().unwrap_or_else(|| self.term.clone()), placeholder: placeholder.to_owned(),
            style: InputStyle::Search, multiline: false,
        }))?, None);
        add_button(&root, tag + SEARCH_NOW, "Rechercher")?;
        if self.scope.can_insert() && !self.collection.is_empty() {
            root.insert(&Node::create(tag + TOGGLE_INSERT_ON_CLICK, &Component::Toggle(Toggle {
                label: "Insérer au clic".to_owned(), on: self.insert_on_click,
            }))?, None);
        }
        let valid = self.search_draft.as_deref().and_then(search::query).is_some();
        let results = self.render_results(valid.then_some((&self.matches, self.offset, self.term.as_str())))?;
        root.insert(&results.node, None);
        let title = if let Some(folder) = self.selected_folder() {
            add_button(&root, tag + OPEN_FOLDER_INFO, "Informations du dossier")?;
            if self.native_count != 0 { add_button(&root, tag + EDIT_SELECTION, "Modifier la sélection de favoris")?; }
            add_button(&root, tag + EXPORT, "Copier l’export de ce dossier")?;
            add_button(&root, tag + RENAME, "Renommer le dossier")?;
            add_button(&root, tag + DELETE, "Supprimer le dossier…")?;
            add_button(&root, tag + SHOW_ALL, "Tous mes favoris")?;
            add_button(&root, tag + FOLDERS, "Mes dossiers GIF")?;
            &folder.name
        } else {
            add_button(&root, tag + FOLDERS, "Mes dossiers GIF")?;
            if !self.collection.is_empty() {
                add_button(&root, tag + COPY_FAVORITES, "Copier tous les liens favoris…")?;
            }
            TITLE
        };
        let mut page = open(root, title, tag)?;
        page.results = Some(results);
        Ok(page)
    }

    fn render_results(&self, results: Option<(&[usize], usize, &str)>) -> Result<RenderedResults, UiError> {
        let base = next_tag().ok_or(UiError::Failed)?;
        let node = column(base)?;
        let Some((matches, offset, term)) = results else {
            node.insert(&label("Saisis une recherche sur une ligne, avec 120 caractères au maximum.", TextStyle::Muted)?, None);
            return Ok(RenderedResults { tags: ResultTags { base, rows: 0 }, node, valid: false });
        };
        let count = matches.len();
        let limit = self.page_size();
        let summary = if count == 0 {
            if !self.library_available && term.is_empty() { "Les favoris Discord sont indisponibles. Tes dossiers sont conservés." }
            else if self.selected_folder().is_some() && term.is_empty() { "Aucun GIF disponible dans ce dossier." }
            else if self.selected_folder().is_some() { "Aucun GIF du dossier ne correspond à cette recherche." }
            else if self.collection.is_empty() { "Aucun GIF dans tes favoris Discord." }
            else { "Aucun favori ne correspond à cette recherche." }.to_owned()
        } else {
            format!("{count} GIF · page {}/{} · {}", offset / limit + 1, count.div_ceil(limit), self.mode.label())
        };
        node.insert(&label(&summary, TextStyle::Muted)?, None);
        let visible = matches.iter().skip(offset).take(limit);
        let rows = visible.len();
        let gallery = if self.previews && rows != 0 {
            Node::create(0, &Component::Scroll(Scroll { columns: 2, max_height: Some(296) })).ok()
        } else { None };
        for (row, &index) in visible.enumerate() {
            let gif = &self.collection[index];
            let tag = base + FIRST_ROW + row as u32;
            let name = gif.label();
            if let Some(gallery) = &gallery {
                let tile = column(0)?;
                if !add_image(&tile, gif, 144, 96) {
                    tile.insert(&label("Aperçu indisponible", TextStyle::Muted)?, None);
                }
                let mut caption: String = name.chars().take(36).collect();
                if caption.len() < name.len() { caption.push('…'); }
                add_button(&tile, tag, &caption)?;
                gallery.insert(&tile, None);
            } else {
                if self.previews { add_image(&node, gif, 144, 96); }
                add_button(&node, tag, &name)?;
            }
        }
        if let Some(gallery) = gallery { node.insert(&gallery, None); }
        if offset > 0 { add_button(&node, base + PREVIOUS, "Précédente")?; }
        if offset + limit < count { add_button(&node, base + NEXT, "Suivante")?; }
        Ok(RenderedResults { tags: ResultTags { base, rows }, node, valid: true })
    }

    fn apply_search(&mut self) -> Result<(), UiError> {
        let Some(current) = self.page.as_ref().and_then(|page| page.results.as_ref()) else { return Ok(()); };
        let term = self.search_draft.as_deref().and_then(search::query);
        if term.as_deref() == current.valid.then_some(self.term.as_str()) { return Ok(()); }
        let matches = term.as_ref().map(|term| self.find_results(term));
        let body = self.render_results(term.as_deref().zip(matches.as_deref()).map(|(term, matches)| (matches, 0, term)))?;
        let Some(page) = self.page.as_mut() else { return Ok(()); };
        let Some(previous) = page.results.as_ref() else { return Ok(()); };
        page.root.insert(&body.node, Some(&previous.node));
        page.root.remove(&previous.node);
        page.results = Some(body);
        if let Some((term, matches)) = term.zip(matches) {
            self.term = term;
            self.matches = matches;
            self.offset = 0;
        }
        Ok(())
    }

    fn selection_page(&self, tag: u32, editor: &Editor) -> Result<Page, UiError> {
        let root = column(tag)?;
        let creating = editor.creation_page.is_some();
        let editor = &editor.selection;
        root.insert(&label(&format!("{} GIF dans la sélection", editor.len()), TextStyle::Muted)?, None);
        root.insert(&Node::create(tag + SEARCH, &Component::Input(Input {
            initial: editor.input.clone().unwrap_or_default(), placeholder: "Rechercher parmi mes favoris…".to_owned(),
            style: InputStyle::Search, multiline: false,
        }))?, None);
        add_button(&root, tag + SEARCH_NOW, "Rechercher")?;
        add_button(&root, tag + FILTER_SELECTION, if editor.selected_only { "Tous les favoris" } else { "GIF sélectionnés seulement" })?;
        if editor.changed() {
            add_button(&root, tag + SAVE_SELECTION, if creating { "Créer le dossier" } else { "Enregistrer la sélection" })?;
        }
        add_button(&root, tag + BACK, if creating { "Annuler la création" } else { "Annuler les modifications" })?;

        let count = editor.matching.len();
        let limit = self.page_size();
        let summary = if count == 0 { "Aucun favori ne correspond à la recherche.".to_owned() }
            else { format!("{count} GIF · page {}/{}", editor.offset / limit + 1, count.div_ceil(limit)) };
        root.insert(&label(&summary, TextStyle::Muted)?, None);
        for (row, &index) in editor.matching.iter().skip(editor.offset).take(limit).enumerate() {
            let gif = &self.collection[index];
            let active = editor.contains(gif.url());
            if self.previews { add_image(&root, gif, 144, 96); }
            let action = if active { "Sélectionné" } else { "Sélectionner" };
            root.insert(&Node::create(tag + FIRST_ROW + row as u32, &Component::Button(Button {
                label: format!("{action} · {}", gif.label()), icon: None, style: ButtonStyle::Secondary, active, disabled: false,
            }))?, None);
        }
        if editor.offset > 0 { add_button(&root, tag + PREVIOUS, "Précédente")?; }
        if editor.offset + limit < count { add_button(&root, tag + NEXT, "Suivante")?; }
        let action = if creating { "Nouveau dossier" } else { "Modifier la sélection" };
        open(root, &format!("{action} · {}", editor.name()), tag)
    }

    fn detail_page(&self, tag: u32, index: usize) -> Result<Page, UiError> {
        let root = column(tag)?;
        let gif = &self.collection[index];
        if self.previews { add_image(&root, gif, 320, 240); }
        if self.scope.can_insert() { add_button(&root, tag + INSERT, "Insérer dans le brouillon")?; }
        add_button(&root, tag + COPY, "Copier le lien")?;
        if self.folders.is_some() && index < self.native_count { add_button(&root, tag + ARRANGE, "Organiser ce favori")?; }
        if self.can_move(index) { add_button(&root, tag + MOVE, "Déplacer dans un autre dossier")?; }
        if self.selected_folder().is_some_and(|folder| folder.is_saved(gif.url())) {
            add_button(&root, tag + OPEN_REMOVE_SAVED, "Retirer le GIF du dossier…")?;
        }
        if gif.preview_url().is_some() { add_button(&root, tag + OPEN_PREVIEW, "Ouvrir l’aperçu public")?; }
        add_button(&root, tag + BACK, "Retour aux résultats")?;
        open(root, &gif.label(), tag)
    }

    fn folder_page(&self, tag: u32, page: FolderPage) -> Result<Page, UiError> {
        let root = column(tag)?;
        let Some(folders) = &self.folders else {
            root.insert(&label("Impossible de relire les dossiers de ce compte.", TextStyle::Muted)?, None);
            add_button(&root, tag + BACK, "Retour aux favoris")?;
            return open(root, "Mes dossiers GIF", tag);
        };
        let title = match page {
            FolderPage::SaveLocal(offset) => {
                if let Some(gif) = &self.pending_gif {
                    if self.previews { add_image(&root, gif, 144, 96); }
                    root.insert(&label(&gif.label(), TextStyle::Heading)?, None);
                    for (row, (_, folder)) in self.ordered_folders().skip(offset).take(FOLDERS_PER_PAGE).enumerate() {
                        let label = format!("Enregistrer dans {}", folder.name);
                        root.insert(&Node::create(tag + FIRST_FOLDER + row as u32, &Component::Button(Button {
                            label, icon: None, style: ButtonStyle::Secondary, active: folder.is_saved(gif.url()),
                            disabled: !folder.can_toggle(gif.url()),
                        }))?, None);
                    }
                    if offset > 0 { add_button(&root, tag + PREVIOUS, "Précédente")?; }
                    if offset + FOLDERS_PER_PAGE < folders.0.len() { add_button(&root, tag + NEXT, "Suivante")?; }
                    add_button(&root, tag + CREATE, "Enregistrer dans un nouveau dossier")?;
                }
                "Enregistrer le GIF sur cet appareil"
            }
            FolderPage::RemoveLocal(index) => {
                if let Some(folder) = self.selected_folder()
                    && let Some(gif) = self.collection.get(index).filter(|gif| folder.is_saved(gif.url())) {
                    root.insert(&label(&format!("Retirer « {} » du dossier « {} » ?", gif.label(), folder.name), TextStyle::Body)?, None);
                    root.insert(&button(tag + CONFIRM_REMOVE_SAVED, "Retirer du dossier", None, ButtonStyle::Danger)?, None);
                }
                "Retirer le GIF"
            }
            FolderPage::List(offset) | FolderPage::AddFavorite { offset, .. } => {
                let gif = match page {
                    FolderPage::AddFavorite { gif, .. } => self.collection.get(gif),
                    _ => None,
                };
                if let Some(gif) = gif {
                    if self.previews { add_image(&root, gif, 144, 96); }
                    root.insert(&label(&gif.label(), TextStyle::Heading)?, None);
                }
                if folders.0.is_empty() { root.insert(&label("Aucun dossier GIF sur cet appareil.", TextStyle::Muted)?, None); }
                for (row, (index, folder)) in self.ordered_folders().skip(offset).take(FOLDERS_PER_PAGE).enumerate() {
                    let row_tag = tag + FIRST_FOLDER + row as u32;
                    if let Some(gif) = gif {
                        let pending = self.pending_folders.contains(&index);
                        let was_included = folder.urls.iter().any(|url| url == gif.url());
                        let included = was_included != pending;
                        let full = !was_included && folder.urls.len() >= MAX_GIFS;
                        let status = if included { "Inclus" } else if full { "Dossier plein" } else { "Non inclus" };
                        let label = format!("{} · {status}{}", folder.name, if pending { " · À enregistrer" } else { "" });
                        root.insert(&Node::create(row_tag, &Component::Button(Button {
                            label, icon: None, style: ButtonStyle::Secondary, active: included, disabled: full,
                        }))?, None);
                    } else {
                        add_button(&root, row_tag, &format!("{} · {} GIF", folder.name, folder.urls.len()))?;
                    }
                }
                if offset > 0 { add_button(&root, tag + PREVIOUS, "Précédente")?; }
                if offset + FOLDERS_PER_PAGE < folders.0.len() { add_button(&root, tag + NEXT, "Suivante")?; }
                if gif.is_some() && !self.pending_folders.is_empty() {
                    let changes = self.pending_folders.len();
                    add_button(&root, tag + SAVE_ARRANGEMENT, &format!("Enregistrer le rangement · {changes}"))?;
                } else {
                    add_button(&root, tag + CREATE, if gif.is_some() { "Ranger dans un nouveau dossier" } else { "Nouveau dossier" })?;
                }
                if gif.is_none() {
                    if self.native_count != 0 {
                        add_button(&root, tag + CREATE_WITH_GIFS, "Créer un dossier avec des GIF")?;
                    }
                    add_button(&root, tag + OPEN_IMPORT, "Importer des dossiers GIF")?;
                    if !folders.0.is_empty() {
                        add_button(&root, tag + OPEN_BACKUP, "Sauvegarder tous mes dossiers GIF")?;
                        add_button(&root, tag + OPEN_RESET, "Supprimer tous les dossiers GIF…")?;
                    }
                }
                if gif.is_some() { "Ranger le GIF" } else { "Mes dossiers GIF" }
            }
            FolderPage::Move { gif, offset } => {
                if let Some(gif) = self.collection.get(gif) {
                    if self.previews { add_image(&root, gif, 144, 96); }
                    root.insert(&label(&gif.label(), TextStyle::Heading)?, None);
                    for (row, (_, folder)) in self.move_targets().skip(offset).take(FOLDERS_PER_PAGE).enumerate() {
                        let exists = folder.urls.iter().any(|url| url == gif.url());
                        let full = !exists && folder.urls.len() >= MAX_GIFS;
                        let name = if exists { format!("{} · GIF déjà présent", folder.name) }
                            else if full { format!("{} · Dossier plein", folder.name) }
                            else { folder.name.clone() };
                        root.insert(&Node::create(tag + FIRST_FOLDER + row as u32, &Component::Button(Button {
                            label: name, icon: None, style: ButtonStyle::Secondary, active: false, disabled: full,
                        }))?, None);
                    }
                    if offset > 0 { add_button(&root, tag + PREVIOUS, "Précédente")?; }
                    if offset + FOLDERS_PER_PAGE < self.move_targets().count() { add_button(&root, tag + NEXT, "Suivante")?; }
                }
                "Choisir le dossier de destination"
            }
            FolderPage::MoveConfirm { gif, target, .. } => {
                if let (Some(gif), Some(source), Some(target)) = (self.collection.get(gif), self.selected_folder(), folders.0.get(target)) {
                    root.insert(&label(&gif.label(), TextStyle::Heading)?, None);
                    let summary = if target.urls.iter().any(|url| url == gif.url()) {
                        format!("Ce GIF est déjà dans « {} ». Le déplacement le retire de « {} ».", target.name, source.name)
                    } else { format!("Déplacer ce GIF de « {} » vers « {} » ?", source.name, target.name) };
                    root.insert(&label(&summary, TextStyle::Body)?, None);
                    add_button(&root, tag + SAVE_MOVE, "Confirmer le déplacement")?;
                }
                "Déplacer le GIF"
            }
            FolderPage::Name { .. } | FolderPage::CreateSelection(_) | FolderPage::NameLocal(_) => {
                root.insert(&Node::create(tag + NAME, &Component::Input(Input {
                    initial: self.name_draft.clone().unwrap_or_default(), placeholder: "Nom du dossier".to_owned(),
                    style: InputStyle::Plain, multiline: false,
                }))?, None);
                let choosing = matches!(page, FolderPage::CreateSelection(_));
                let action = if choosing { "Choisir les GIF" } else if matches!(page, FolderPage::NameLocal(_)) {
                    "Créer et enregistrer le GIF"
                } else { "Enregistrer le nom" };
                add_button(&root, tag + SAVE_NAME, action)?;
                if matches!(page, FolderPage::Name { rename: Some(_), .. }) { "Renommer le dossier GIF" }
                else { "Nouveau dossier GIF" }
            }
            FolderPage::Delete(index) => {
                if let Some(folder) = folders.0.get(index) {
                    root.insert(&label(&format!("Supprimer le dossier « {} » sur cet appareil ?", folder.name), TextStyle::Muted)?, None);
                    add_button(&root, tag + CONFIRM_DELETE, "Supprimer ce dossier")?;
                }
                "Supprimer le dossier GIF"
            }
            FolderPage::Information(offset) => {
                if let Some(folder) = self.selected_folder() {
                    root.insert(&label(&folder.name, TextStyle::Heading)?, None);
                    root.insert(&label(&format!("GIF référencés · {}", folder.urls.len()), TextStyle::Body)?, None);
                    let created = date_text(folder.created_at()).map_or_else(
                        || "Date de création inconnue".to_owned(), |date| format!("Créé le {date}"),
                    );
                    let modified = date_text(folder.modified_at()).map_or_else(
                        || "Date de modification inconnue".to_owned(), |date| format!("Modifié le {date}"),
                    );
                    root.insert(&label(&created, TextStyle::Muted)?, None);
                    root.insert(&label(&modified, TextStyle::Muted)?, None);
                    if self.library_available {
                        let missing = folder.missing_indices(&self.collection);
                        let found = folder.urls.len() - missing.len();
                        root.insert(&label(&format!("GIF disponibles · {found}   |   GIF absents · {}", missing.len()), TextStyle::Body)?, None);
                        if !missing.is_empty() {
                            root.insert(&label("Sélectionne un GIF absent pour retirer son lien de ce dossier.", TextStyle::Muted)?, None);
                        }
                        for (row, &entry) in missing.iter().skip(offset).take(FOLDERS_PER_PAGE).enumerate() {
                            let name = search::link_label(&folder.urls[entry]).unwrap_or_else(|| "Lien du GIF".to_owned());
                            add_button(&root, tag + FIRST_FOLDER + row as u32, &name)?;
                        }
                        if offset > 0 { add_button(&root, tag + PREVIOUS, "Précédente")?; }
                        if offset + FOLDERS_PER_PAGE < missing.len() { add_button(&root, tag + NEXT, "Suivante")?; }
                    } else {
                        root.insert(&label("Les favoris Discord sont indisponibles. Actualise-les pour vérifier les liens de ce dossier.",
                            TextStyle::Muted)?, None);
                    }
                    add_button(&root, tag + REFRESH_FOLDER_INFO, "Actualiser les favoris Discord")?;
                }
                "Informations du dossier GIF"
            }
            FolderPage::ConfirmMissingRemoval { entry, .. } => {
                if let Some(folder) = self.selected_folder() && let Some(url) = folder.urls.get(entry) {
                    root.insert(&label(&format!("Retirer ce lien du dossier « {} » ?", folder.name), TextStyle::Body)?, None);
                    root.insert(&label(url, TextStyle::Code)?, None);
                    root.insert(&button(tag + REMOVE_MISSING, "Retirer le lien", None, ButtonStyle::Danger)?, None);
                }
                "Retirer un GIF absent"
            }
            FolderPage::ImportPaste => {
                root.insert(&label("Colle le JSON d’un export GifCollections ou d’une sauvegarde DataStore Classic du compte actif (1 Mio maximum).",
                    TextStyle::Muted)?, None);
                root.insert(&Node::create(tag + IMPORT_INPUT, &Component::Input(Input {
                    initial: String::new(), placeholder: "JSON des dossiers GIF".to_owned(), style: InputStyle::Plain, multiline: true,
                }))?, None);
                add_button(&root, tag + READ_IMPORT, "Lire les dossiers")?;
                "Importer des dossiers GIF"
            }
            FolderPage::ImportChoose(offset) => {
                let imported = self.import.as_ref().map(|import| import.folders.as_slice()).unwrap_or_default();
                for (row, selected) in imported.iter().skip(offset).take(FOLDERS_PER_PAGE).enumerate() {
                    let folder = &selected.folder;
                    add_button(&root, tag + FIRST_FOLDER + row as u32, &format!("{} · {} GIF", folder.name, folder.urls.len()))?;
                }
                if offset > 0 { add_button(&root, tag + PREVIOUS, "Précédente")?; }
                if offset + FOLDERS_PER_PAGE < imported.len() { add_button(&root, tag + NEXT, "Suivante")?; }
                if imported.len() > 1 { add_button(&root, tag + IMPORT_ALL, "Importer tous ces dossiers")?; }
                "Choisir les dossiers GIF à importer"
            }
            FolderPage::ImportConfirm(_) => {
                if let Some(plan) = self.import.as_ref().and_then(|import| import.plan.as_ref()) {
                    let mut references = false;
                    for folder in &plan.after.0[plan.first..] {
                        let linked = folder.urls.len() - folder.saved_count();
                        references |= linked != 0;
                        let summary = format!("{} · {} GIF enregistrés · {linked} liens vers les favoris",
                            folder.name, folder.saved_count());
                        root.insert(&label(&summary, TextStyle::Body)?, None);
                    }
                    if references {
                        root.insert(&label("Les liens vers les favoris affichent les GIF lorsqu’ils figurent dans tes favoris Discord.",
                            TextStyle::Muted)?, None);
                    }
                    if plan.skipped != 0 {
                        root.insert(&label(&format!("{} référence(s) en double ou non admissible(s).", plan.skipped), TextStyle::Muted)?, None);
                    }
                    add_button(&root, tag + SAVE_IMPORT, "Confirmer l’import")?;
                }
                "Confirmer l’import des dossiers GIF"
            }
            FolderPage::Backup(_) => {
                let (count, references) = folders.counts();
                root.insert(&label(&format!("{count} dossier(s) · {references} référence(s) GIF"), TextStyle::Body)?, None);
                root.insert(&label("Le JSON contient les noms et les liens de tes dossiers, y compris les GIF absents des favoris. Réimporte-le avec ce même compte Discord.",
                    TextStyle::Muted)?, None);
                add_button(&root, tag + COPY_BACKUP, "Copier la sauvegarde")?;
                "Sauvegarder les dossiers GIF"
            }
            FolderPage::Reset(_) => {
                let (count, references) = folders.counts();
                root.insert(&label("Supprimer tous les dossiers GIF de ce compte sur cet appareil ?", TextStyle::Body)?, None);
                root.insert(&label(&format!("Dossiers · {count}   |   Liens GIF · {references}"), TextStyle::Muted)?, None);
                add_button(&root, tag + COPY_BACKUP, "Copier une sauvegarde")?;
                root.insert(&button(tag + CONFIRM_RESET, "Supprimer tous les dossiers", None, ButtonStyle::Danger)?, None);
                "Supprimer les dossiers GIF"
            }
        };
        let back = match page {
            FolderPage::AddFavorite { .. } if !self.pending_folders.is_empty() => "Annuler le rangement",
            FolderPage::Reset(_) => "Annuler",
            _ => "Retour",
        };
        add_button(&root, tag + BACK, back)?;
        open(root, title, tag)
    }
}

fn present(mut browser: Browser) {
    if active_scope() != Some(browser.scope) { return; }
    if !matches!(browser.management, Some(FolderPage::AddFavorite { .. })) { browser.pending_folders.clear(); }
    if !matches!(browser.management, Some(FolderPage::SaveLocal(_) | FolderPage::NameLocal(_))) { browser.pending_gif = None; }
    browser.page = None;
    let Some(tag) = next_tag() else { return; };
    let page = match (&browser.editor, browser.management, browser.selection) {
        (Some(editor), _, _) => browser.selection_page(tag, editor),
        (_, Some(page), _) => browser.folder_page(tag, page),
        (_, _, Some(index)) => browser.detail_page(tag, index),
        _ => {
            if browser.live_search
                && let Some(term) = browser.search_draft.as_deref().and_then(search::query)
                && term != browser.term
            {
                browser.term = term;
                browser.refresh_results();
            }
            browser.results_page(tag)
        }
    };
    if active_scope() != Some(browser.scope) { return; }
    match page {
        Ok(page) => {
            browser.page = Some(page);
            BROWSER.set(Some(browser));
        }
        Err(_) => toast("Impossible d’afficher les GIF favoris."),
    }
}

fn close() {
    LOADING.take();
    BROWSER.take();
    EXPORTING.set(None);
    FOLDER_WRITE.set(None);
}

fn open_folder_reset() {
    let Some(scope) = active_scope() else { return toast("Compte Discord actif indisponible."); };
    let Some(folders) = read_folders(scope.account()) else { return toast("Impossible de relire les dossiers de ce compte."); };
    if folders.0.is_empty() { return toast("Aucun dossier GIF à supprimer."); }
    close();
    let mut browser = Browser::new(scope, Vec::new(), false, Some(folders));
    browser.management = Some(FolderPage::Reset(None));
    present(browser);
}

async fn browse(event_place: Option<Place>, initial: OpenView<'_>) {
    let Some(scope) = active_scope() else { return toast("Compte Discord actif indisponible."); };
    if event_place.is_some_and(|place| scope_for(place) != Some(scope)) { return; }
    if LOADING.with_borrow(Option::is_some) { return; }
    close();
    let Some(tag) = next_tag() else { return; };
    let page = column(tag).and_then(|root| {
        root.insert(&label("Lecture des favoris Discord…", TextStyle::Muted)?, None);
        open(root, TITLE, tag)
    });
    let Ok(page) = page else { return toast("Impossible d’afficher les GIF favoris."); };
    if active_scope() != Some(scope) { return; }
    LOADING.set(Some(page));
    let result = favorite_gifs().await;
    if !LOADING.with_borrow(|page| page.as_ref().is_some_and(|page| page.tag == tag)) { return; }
    LOADING.take();
    if active_scope() != Some(scope) { return; }
    let library = result.map_err(|error| match error {
        FavoritesError::NoSessionYet => "Discord n’a pas encore ouvert la session de ce compte.",
        _ => "Impossible de lire les GIF favoris Discord.",
    }).and_then(|rows| search::library(rows, |gif| Gif::new(&gif.url, &gif.src, gif.width, gif.height)).map_err(|error| match error {
        LibraryError::TooMany => "La liste dépasse la limite de 5 000 GIF.",
        LibraryError::NoPublicLinks => "Aucun lien public valide dans ces favoris.",
    }));
    let (collection, library_available) = match library {
        Ok(collection) => (collection, true),
        Err(_) if matches!(initial, OpenView::Folders | OpenView::PickerSave(_)) => (Vec::new(), false),
        Err(message) => return toast(message),
    };
    let mut browser = Browser::new(scope, collection, library_available, read_folders(scope.account()));
    match initial {
        OpenView::Results => {}
        OpenView::Folders => browser.management = Some(FolderPage::List(0)),
        OpenView::PickerFavorite(url) => {
            let Some(gif) = search::favorite_position(browser.native_favorites(), url) else {
                return toast("Ce GIF ne figure pas dans les favoris du compte actif.");
            };
            browser.selection = Some(gif);
            browser.management = Some(FolderPage::AddFavorite { gif, offset: 0 });
        }
        OpenView::PickerSave(gif) => {
            browser.pending_gif = Some(gif);
            browser.management = Some(FolderPage::SaveLocal(0));
        }
    }
    present(browser);
}

fn folder_event(browser: &mut Browser, page: FolderPage, delta: u32, event: Event) -> bool {
    match (page, delta, event) {
        (_, BACK, Event::Press) => {
            browser.management = match page {
                FolderPage::NameLocal(offset) => Some(FolderPage::SaveLocal(offset)),
                FolderPage::Name { gif: Some(gif), .. } => Some(FolderPage::AddFavorite { gif, offset: 0 }),
                FolderPage::Name { rename: None, .. } => Some(FolderPage::List(0)),
                FolderPage::CreateSelection(offset) => Some(FolderPage::List(offset)),
                FolderPage::ImportPaste => { browser.import = None; Some(FolderPage::List(0)) }
                FolderPage::ImportChoose(_) => { browser.import = Some(FolderImport::default()); Some(FolderPage::ImportPaste) }
                FolderPage::ImportConfirm(offset) => {
                    if let Some(import) = &mut browser.import { import.plan = None; }
                    Some(FolderPage::ImportChoose(offset))
                }
                FolderPage::MoveConfirm { gif, offset, .. } => Some(FolderPage::Move { gif, offset }),
                FolderPage::ConfirmMissingRemoval { offset, .. } => Some(FolderPage::Information(offset)),
                FolderPage::Backup(offset) | FolderPage::Reset(Some(offset)) => Some(FolderPage::List(offset)),
                _ => None,
            };
        }
        (FolderPage::SaveLocal(offset), CREATE, Event::Press) => {
            browser.name_draft = Some(String::new());
            browser.management = Some(FolderPage::NameLocal(offset));
        }
        (FolderPage::SaveLocal(offset), direction @ (PREVIOUS | NEXT), Event::Press) => {
            let Some(next) = folder_offset(browser, offset, direction) else { return false; };
            browser.management = Some(FolderPage::SaveLocal(next));
        }
        (FolderPage::SaveLocal(offset), row, Event::Press) if (FIRST_FOLDER..FIRST_FOLDER + FOLDERS_PER_PAGE as u32).contains(&row) => {
            let Some(index) = browser.ordered_folders().nth(offset + (row - FIRST_FOLDER) as usize).map(|(index, _)| index)
                else { return false; };
            return browser.save_picked(Some(index), "");
        }
        (FolderPage::NameLocal(_), NAME, Event::Submit(value)) => {
            browser.name_draft = bounded_draft(&value);
            let Some(name) = browser.name_draft.clone() else { return false; };
            return browser.save_picked(None, &name);
        }
        (FolderPage::RemoveLocal(index), CONFIRM_REMOVE_SAVED, Event::Press) => {
            let Some(folder) = browser.folder else { return false; };
            let Some(url) = browser.collection.get(index).map(|gif| gif.url().to_owned()) else { return false; };
            let time = now();
            if browser.save_folders(|folders| folders.remove_saved(folder, &url, time)) {
                browser.management = None;
                browser.refresh_results();
                toast("GIF retiré du dossier.");
            }
        }
        (FolderPage::List(_), CREATE, Event::Press) => browser.begin_folder_name(None, None),
        (FolderPage::List(offset), CREATE_WITH_GIFS, Event::Press) if browser.native_count != 0 => {
            browser.name_draft = Some(String::new());
            browser.management = Some(FolderPage::CreateSelection(offset));
        }
        (FolderPage::Information(offset), action, Event::Press) if browser.library_available => {
            let Some(folder) = browser.selected_folder() else { return false; };
            let missing = folder.missing_indices(&browser.collection);
            match action {
                PREVIOUS if offset > 0 => browser.management = Some(FolderPage::Information(offset.saturating_sub(FOLDERS_PER_PAGE))),
                NEXT if offset + FOLDERS_PER_PAGE < missing.len() => {
                    browser.management = Some(FolderPage::Information(offset + FOLDERS_PER_PAGE));
                }
                row if (FIRST_FOLDER..FIRST_FOLDER + FOLDERS_PER_PAGE as u32).contains(&row) => {
                    let Some(&entry) = missing.get(offset + (row - FIRST_FOLDER) as usize) else { return false; };
                    browser.management = Some(FolderPage::ConfirmMissingRemoval { offset, entry });
                }
                _ => return false,
            }
        }
        (FolderPage::List(_), OPEN_IMPORT, Event::Press) => {
            browser.import = Some(FolderImport::default());
            browser.management = Some(FolderPage::ImportPaste);
        }
        (FolderPage::List(offset), OPEN_BACKUP, Event::Press) if browser.folders.as_ref().is_some_and(|folders| !folders.0.is_empty()) => {
            browser.management = Some(FolderPage::Backup(offset));
        }
        (FolderPage::List(offset), OPEN_RESET, Event::Press) if browser.folders.as_ref().is_some_and(|folders| !folders.0.is_empty()) => {
            browser.management = Some(FolderPage::Reset(Some(offset)));
        }
        (FolderPage::Backup(_) | FolderPage::Reset(_), COPY_BACKUP, Event::Press) => {
            let account = browser.scope.account();
            let fresh = read_folders(account);
            if fresh != browser.folders {
                browser.folder_changed(fresh);
                toast("Les dossiers GIF ont changé. Vérifie la liste avant de copier la sauvegarde.");
                return true;
            }
            let Some(fresh) = fresh else { return false; };
            if active_scope() != Some(browser.scope) { return false; }
            match fresh.to_datastore_backup(account) {
                Ok(text) => {
                    if active_scope() != Some(browser.scope) { return false; }
                    copy(&text);
                    toast("Sauvegarde des dossiers GIF copiée.");
                    if let FolderPage::Backup(offset) = page {
                        browser.management = Some(FolderPage::List(offset));
                    } else { return false; }
                }
                Err(error) => { toast(error.label()); return false; }
            }
        }
        (FolderPage::ImportPaste, IMPORT_INPUT, Event::Input(input) | Event::Submit(input)) => {
            if let Some(import) = &mut browser.import { import.draft = (input.len() <= MAX_IMPORT_BYTES).then_some(input); }
            return false;
        }
        (FolderPage::ImportPaste, READ_IMPORT, Event::Press) => {
            let Some(import) = &mut browser.import else { return false; };
            let parsed = import.draft.as_deref().ok_or(FolderError::Invalid)
                .and_then(|input| read_import(input, browser.scope.account()));
            match parsed {
                Ok(folders) if folders.is_empty() => { toast("Cet export ne contient aucun dossier GIF."); return false; }
                Ok(folders) => {
                    import.draft = None;
                    import.folders = folders;
                    browser.management = Some(FolderPage::ImportChoose(0));
                }
                Err(FolderError::Invalid) => {
                    toast("Colle un export GifCollections valide ou les dossiers DataStore du compte actif.");
                    return false;
                }
                Err(error) => { toast(error.label()); return false; }
            }
        }
        (FolderPage::ImportChoose(offset), PREVIOUS, Event::Press) if offset != 0 => {
            browser.management = Some(FolderPage::ImportChoose(offset.saturating_sub(FOLDERS_PER_PAGE)));
        }
        (FolderPage::ImportChoose(offset), NEXT, Event::Press)
            if browser.import.as_ref().is_some_and(|import| offset + FOLDERS_PER_PAGE < import.folders.len()) => {
            browser.management = Some(FolderPage::ImportChoose(offset + FOLDERS_PER_PAGE));
        }
        (FolderPage::ImportChoose(offset), row, Event::Press) if (FIRST_FOLDER..FIRST_FOLDER + FOLDERS_PER_PAGE as u32).contains(&row) => {
            return browser.preview_import(offset, Some(offset + (row - FIRST_FOLDER) as usize));
        }
        (FolderPage::ImportChoose(offset), IMPORT_ALL, Event::Press) => return browser.preview_import(offset, None),
        (FolderPage::ImportConfirm(offset), SAVE_IMPORT, Event::Press) => return browser.save_import(offset),
        (FolderPage::AddFavorite { gif, .. }, CREATE, Event::Press) if browser.pending_folders.is_empty() => {
            browser.begin_folder_name(None, Some(gif));
        }
        (FolderPage::CreateSelection(offset), NAME, Event::Submit(value)) => {
            browser.name_draft = bounded_draft(&value);
            let Some(folders) = &browser.folders else { return false; };
            let draft = match folders.draft(&value) {
                Ok(draft) => draft,
                Err(error) => { toast(error.label()); return false; }
            };
            browser.editor = Some(Editor {
                selection: Selection::new(&draft, browser.native_favorites(), browser.mode),
                creation_page: Some(offset),
            });
            browser.name_draft = None;
            browser.management = None;
        }
        (FolderPage::Name { rename, gif }, NAME, Event::Submit(value)) => {
            browser.name_draft = bounded_draft(&value);
            let link = gif.and_then(|index| browser.collection.get(index)).map(|gif| gif.url().to_owned());
            let mut selected = rename;
            let time = now();
            if browser.save_folders(|folders| match rename {
                Some(index) => folders.rename(index, &value, time),
                None => folders.create(&value, link.as_deref(), time).map(|index| selected = Some(index)),
            }) {
                browser.folder = selected;
                browser.management = None;
                browser.reset_search();
            }
        }
        (FolderPage::Delete(index), CONFIRM_DELETE, Event::Press) => {
            if browser.save_folders(|folders| folders.remove(index)) {
                browser.folder = None;
                browser.management = Some(FolderPage::List(0));
                browser.refresh_results();
            }
        }
        (FolderPage::List(offset), direction @ (PREVIOUS | NEXT), Event::Press) => {
            if let Some(next) = folder_offset(browser, offset, direction) {
                browser.management = Some(FolderPage::List(next));
            }
        }
        (FolderPage::AddFavorite { gif, offset }, direction @ (PREVIOUS | NEXT), Event::Press) => {
            if let Some(next) = folder_offset(browser, offset, direction) {
                browser.management = Some(FolderPage::AddFavorite { gif, offset: next });
            }
        }
        (FolderPage::Move { gif, offset }, PREVIOUS, Event::Press) if offset != 0 => {
            browser.management = Some(FolderPage::Move { gif, offset: offset.saturating_sub(FOLDERS_PER_PAGE) });
        }
        (FolderPage::Move { gif, offset }, NEXT, Event::Press) if offset + FOLDERS_PER_PAGE < browser.move_targets().count() => {
            browser.management = Some(FolderPage::Move { gif, offset: offset + FOLDERS_PER_PAGE });
        }
        (FolderPage::Move { gif, offset }, row, Event::Press) if (FIRST_FOLDER..FIRST_FOLDER + FOLDERS_PER_PAGE as u32).contains(&row) => {
            let Some(link) = browser.collection.get(gif).map(Gif::url) else { return false; };
            let Some((target, folder)) = browser.move_targets().nth(offset + (row - FIRST_FOLDER) as usize) else { return false; };
            if folder.urls.len() >= MAX_GIFS && !folder.urls.iter().any(|url| url == link) { return false; }
            browser.management = Some(FolderPage::MoveConfirm { gif, offset, target });
        }
        (FolderPage::List(offset), row, Event::Press) if (FIRST_FOLDER..FIRST_FOLDER + FOLDERS_PER_PAGE as u32).contains(&row) => {
            let Some(index) = browser.ordered_folders().nth(offset + (row - FIRST_FOLDER) as usize).map(|(index, _)| index)
                else { return false; };
            browser.folder = Some(index);
            browser.management = None;
            browser.reset_search();
        }
        (FolderPage::AddFavorite { gif, offset }, row, Event::Press)
            if (FIRST_FOLDER..FIRST_FOLDER + FOLDERS_PER_PAGE as u32).contains(&row) => {
            let Some(gif) = browser.collection.get(gif) else { return false; };
            let Some((index, folder)) = browser.ordered_folders().nth(offset + (row - FIRST_FOLDER) as usize)
                else { return false; };
            if !folder.can_toggle(gif.url()) { return false; }
            if !browser.pending_folders.remove(&index) { browser.pending_folders.insert(index); }
        }
        _ => return false,
    }
    true
}

fn bounded_draft(value: &str) -> Option<String> {
    (value.len() <= MAX_DRAFT_BYTES).then(|| value.to_owned())
}

fn folder_offset(browser: &Browser, offset: usize, direction: u32) -> Option<usize> {
    match direction {
        PREVIOUS if offset > 0 => Some(offset.saturating_sub(FOLDERS_PER_PAGE)),
        NEXT if offset + FOLDERS_PER_PAGE < browser.folders.as_ref()?.0.len() => Some(offset + FOLDERS_PER_PAGE),
        _ => None,
    }
}

fn selection_event(browser: &mut Browser, delta: u32, event: Event) -> bool {
    let limit = browser.page_size();
    let Some(editor) = browser.editor.as_mut().map(|editor| &mut editor.selection) else { return false; };
    let (delta, event) = match (delta, event) {
        (SEARCH, Event::Input(value)) => {
            editor.input = bounded_draft(&value);
            return false;
        }
        (SEARCH_NOW, Event::Press) => {
            let Some(query) = editor.input.clone() else {
                toast("Saisis une recherche sur une ligne, avec 120 caractères au maximum.");
                return false;
            };
            (SEARCH, Event::Submit(query))
        }
        other => other,
    };
    match (delta, event) {
        (SEARCH, Event::Submit(query)) => {
            if !editor.search(&query, &browser.collection[..browser.native_count], browser.mode) {
                toast("Saisis une recherche sur une ligne, avec 120 caractères au maximum.");
                return false;
            }
        }
        (FILTER_SELECTION, Event::Press) => editor.toggle_selected_only(&browser.collection[..browser.native_count], browser.mode),
        (PREVIOUS, Event::Press) if editor.offset > 0 => editor.offset = editor.offset.saturating_sub(limit),
        (NEXT, Event::Press) if editor.offset + limit < editor.matching.len() => editor.offset += limit,
        (row, Event::Press) if (FIRST_ROW..FIRST_ROW + limit as u32).contains(&row) => {
            if let Err(error) = editor.toggle_row((row - FIRST_ROW) as usize, limit, &browser.collection[..browser.native_count], browser.mode) {
                if error == FolderError::Full { toast(&format!("Un dossier peut contenir jusqu’à {MAX_GIFS} GIF.")); }
                else { toast(error.label()); }
                return false;
            }
        }
        _ => return false,
    }
    true
}

fn cancel_folder_write(tag: u32) {
    if FOLDER_WRITE.get() == Some(tag) { FOLDER_WRITE.set(None); }
}

async fn fresh_favorites(browser: Browser, tag: u32, failure: &str) -> Option<(Browser, Vec<Gif>)> {
    let scope = browser.scope;
    BROWSER.set(Some(browser));
    if FOLDER_WRITE.get().is_some() { return None; }
    FOLDER_WRITE.set(Some(tag));
    let result = favorite_gifs().await;
    if FOLDER_WRITE.get() != Some(tag) { return None; }
    FOLDER_WRITE.set(None);
    let browser = BROWSER.take()?;
    if browser.scope != scope || browser.page.as_ref().is_none_or(|page| page.tag != tag) {
        BROWSER.set(Some(browser));
        return None;
    }
    if active_scope() != Some(scope) { return None; }
    let Some(favorites) = result.ok().and_then(|rows| {
        search::library(rows, |gif| Gif::new(&gif.url, &gif.src, gif.width, gif.height)).ok()
    }) else {
        toast(failure);
        BROWSER.set(Some(browser));
        return None;
    };
    Some((browser, favorites))
}

async fn save_selection(browser: Browser, tag: u32) {
    let Some((mut browser, favorites)) = fresh_favorites(browser, tag, FAVORITES_WRITE_ERROR).await else { return; };
    let Some(editor) = browser.editor.take() else { return present(browser); };
    if editor.creation_page.is_some() { return save_new_selection(browser, editor, favorites); }
    let Some(index) = browser.folder else { return present(browser); };
    let mut favorites_changed = false;
    let time = now();
    let saved = browser.save_folders(|folders| {
        let update = folders.apply_selection(index, &editor.selection, &favorites, time);
        favorites_changed = update == Err(FolderError::FavoritesChanged);
        update
    });
    if saved || favorites_changed {
        browser.replace_favorites(favorites);
        browser.refresh_results();
        if saved { toast("Sélection du dossier enregistrée."); }
    } else if browser.management.is_none() {
        browser.editor = Some(editor);
    }
    present(browser);
}

fn save_new_selection(mut browser: Browser, mut editor: Editor, favorites: Vec<Gif>) {
    let mut created = None;
    let mut favorites_changed = false;
    let time = now();
    let saved = browser.save_folders(|folders| {
        let result = folders.create_selected(&editor.selection, &favorites, time);
        favorites_changed = result == Err(FolderError::FavoritesChanged);
        result.map(|index| created = Some(index))
    });
    if saved {
        browser.folder = created;
        browser.replace_favorites(favorites);
        browser.reset_search();
        toast("Dossier GIF créé avec sa sélection.");
    } else if browser.management.is_none() {
        if favorites_changed {
            editor.selection.refresh_draft(&favorites, browser.mode);
            browser.replace_favorites(favorites);
            browser.refresh_results();
        }
        browser.editor = Some(editor);
    }
    present(browser);
}

async fn save_move(mut browser: Browser, tag: u32) {
    let (Some(source), Some(FolderPage::MoveConfirm { gif, target, .. })) = (browser.folder, browser.management) else {
        return present(browser);
    };
    let Some(url) = browser.collection.get(gif).map(|gif| gif.url().to_owned()) else { return present(browser); };
    let favorites = if browser.selected_folder().is_some_and(|folder| folder.is_saved(&url)) {
        None
    } else {
        let Some((verified, favorites)) = fresh_favorites(browser, tag, FAVORITES_WRITE_ERROR).await else { return; };
        browser = verified;
        Some(favorites)
    };
    let mut favorites_changed = false;
    let time = now();
    let saved = browser.save_folders(|folders| {
        let update = match favorites.as_deref() {
            Some(favorites) => folders.move_gif(source, target, &url, favorites, time),
            None => folders.move_saved(source, target, &url, time),
        };
        favorites_changed = update == Err(FolderError::FavoritesChanged);
        update
    });
    if saved || favorites_changed {
        if let Some(favorites) = favorites { browser.replace_favorites(favorites); }
        if saved {
            browser.folder = Some(target);
            toast("GIF déplacé.");
        }
        browser.management = None;
        browser.reset_search();
    }
    present(browser);
}

async fn save_favorite_folder(browser: Browser, tag: u32, page: FolderPage, delta: u32, event: Event, gif: usize) {
    let Some((mut browser, favorites)) = fresh_favorites(browser, tag, FAVORITES_WRITE_ERROR).await else { return; };
    let Some(url) = browser.collection.get(gif).map(|gif| gif.url().to_owned()) else { return present(browser); };
    let Some(current_gif) = favorites.iter().position(|gif| gif.url() == url) else {
        browser.replace_favorites(favorites);
        browser.management = Some(FolderPage::List(0));
        browser.name_draft = None;
        browser.refresh_results();
        toast("Ce GIF ne figure plus dans les favoris. Les dossiers n’ont pas changé.");
        return present(browser);
    };
    if delta == SAVE_ARRANGEMENT {
        let changes = browser.pending_folders.clone();
        let time = now();
        if browser.save_folders(|folders| folders.arrange_gif(&url, &changes, &favorites, time)) {
            browser.replace_favorites(favorites);
            browser.management = None;
            browser.refresh_results();
            if browser.matches.contains(&current_gif) { browser.selection = Some(current_gif); }
            toast("Rangement du GIF enregistré.");
        }
        return present(browser);
    }
    if folder_event(&mut browser, page, delta, event) { present(browser); }
    else { BROWSER.set(Some(browser)); }
}

async fn refresh_folder_information(browser: Browser, tag: u32, offset: usize) {
    let Some((mut browser, favorites)) = fresh_favorites(browser, tag, "Impossible d’actualiser les GIF favoris Discord.").await
        else { return; };
    browser.update_folder_information(favorites, offset);
    present(browser);
}

async fn remove_missing(browser: Browser, tag: u32, offset: usize, entry: usize) {
    let Some((mut browser, favorites)) = fresh_favorites(browser, tag, FAVORITES_WRITE_ERROR).await else { return; };
    let Some(index) = browser.folder else { return present(browser); };
    let Some(url) = browser.selected_folder().and_then(|folder| folder.urls.get(entry)).cloned() else { return present(browser); };
    let time = now();
    let mut favorite_present = false;
    let saved = browser.save_folders(|folders| {
        let result = folders.remove_missing(index, &url, &favorites, time);
        favorite_present = result == Err(FolderError::FavoritePresent);
        result
    });
    if saved || favorite_present { browser.update_folder_information(favorites, offset); }
    if saved { toast("Lien retiré du dossier."); }
    present(browser);
}

async fn copy_folder(browser: Browser, tag: u32) {
    let Some(folder) = browser.selected_folder().cloned() else { return BROWSER.set(Some(browser)); };
    let scope = browser.scope;
    let index = browser.folder;
    let baseline = browser.folders.clone();
    BROWSER.set(Some(browser));
    if EXPORTING.get().is_some() { return; }
    EXPORTING.set(Some(tag));
    let result = favorite_gifs().await;
    if EXPORTING.get() != Some(tag) { return; }
    EXPORTING.set(None);
    if active_scope() != Some(scope) || !BROWSER.with_borrow(|current| current.as_ref().is_some_and(|current| {
        current.scope == scope && current.folder == index && current.page.as_ref().is_some_and(|view| view.tag == tag)
    })) {
        return;
    }
    if read_folders(scope.account()) != baseline { return toast("Ce dossier a changé. Ouvre-le à nouveau avant de le copier."); }
    let favorites = result.ok().and_then(|rows| {
        search::library(rows, |gif| Gif::new(&gif.url, &gif.src, gif.width, gif.height)).ok()
    });
    let Some(text) = folder.to_gif_collections(favorites.as_deref().unwrap_or_default()) else {
        return toast("Le dossier ne contient aucun GIF exportable, ou l’export est trop volumineux.");
    };
    if active_scope() == Some(scope) {
        copy(&text);
        toast(if favorites.is_some() { "Export du dossier GIF copié au format GifCollections." }
            else { "Export des GIF enregistrés sur cet appareil copié. Les favoris Discord étaient indisponibles." });
    }
}

async fn copy_favorites(scope: Scope) {
    if active_scope() != Some(scope) || EXPORTING.get().is_some() { return; }
    let Some(tag) = next_tag() else { return; };
    EXPORTING.set(Some(tag));
    let result = favorite_gifs().await;
    if EXPORTING.get() != Some(tag) { return; }
    if active_scope() != Some(scope) {
        EXPORTING.set(None);
        return;
    }

    let export = result.map_err(|error| match error {
        FavoritesError::NoSessionYet => "Discord n’a pas encore ouvert la session de ce compte.",
        _ => "Impossible de lire les GIF favoris Discord.",
    }).and_then(|rows| search::favorites_export(rows.iter().map(|gif| gif.url.as_str())).map_err(|error| match error {
        ExportError::Empty => "Tu n’as encore aucun GIF favori.",
        ExportError::TooMany => "La liste dépasse la limite de 5 000 GIF.",
        ExportError::TooLarge => "Les liens dépassent la limite d’export de 8 Mio.",
        ExportError::NoPublicLinks => "Aucun lien public valide dans ces favoris.",
    }));
    let export = match export {
        Ok(export) => export,
        Err(message) => {
            EXPORTING.set(None);
            return toast(message);
        }
    };

    let mut message = if export.count == 1 {
        "Le lien sera copié dans ton presse-papiers.".to_owned()
    } else {
        format!("{} liens seront copiés dans ton presse-papiers, un par ligne.", export.count)
    };
    match export.skipped {
        0 => {},
        1 => message.push_str(" Une entrée est ignorée car elle est en double ou sans lien public valide."),
        count => message.push_str(&format!(" {count} entrées sont ignorées car elles sont en double ou sans lien public valide.")),
    }
    let accepted = choose(
        Some("Exporter mes GIF favoris".to_owned()),
        Some(message),
        vec![
            MenuChoice { label: "Copier".to_owned(), icon: None, danger: false },
            MenuChoice { label: "Annuler".to_owned(), icon: None, danger: false },
        ],
    ).await;
    if EXPORTING.get() != Some(tag) { return; }
    EXPORTING.set(None);
    if accepted == Some(0) && active_scope() == Some(scope) {
        copy(&export.text);
        toast("Liens des GIF favoris copiés.");
    }
}

fn refresh_search_panel(mut browser: Browser) {
    if browser.apply_search().is_err() { toast("Impossible d’actualiser les résultats GIF."); }
    BROWSER.set(Some(browser));
}

fn confirm_folder_reset(mut browser: Browser, return_offset: Option<usize>) {
    if browser.save_folders(Folders::clear) {
        toast("Tous les dossiers GIF de ce compte ont été supprimés sur cet appareil.");
        if return_offset.is_none() { return; }
        let folders = browser.folders.take();
        browser.folder_changed(folders);
    }
    present(browser);
}

fn insert_favorite(browser: Browser, index: usize, event_place: Place) {
    let scope = browser.scope;
    let event = scope_for(event_place);
    if !scope.allows_insert(event, active_scope()) { return BROWSER.set(Some(browser)); }
    let Some(gif) = browser.collection.get(index) else { return BROWSER.set(Some(browser)); };
    let text = format!("{} ", gif.url());
    drop(browser);
    if scope.allows_insert(event, active_scope()) && insert_composer(&text).is_err() {
        toast("Impossible d’insérer le GIF dans ce brouillon.");
    }
}

async fn dispatch(tag: u32, event: Event, place: Place) {
    if LOADING.with_borrow(|page| page.as_ref().is_some_and(|page| page.tag == tag))
        && matches!(event, Event::Dismissed)
    {
        LOADING.take();
        return;
    }
    let Some(mut browser) = BROWSER.take() else { return; };
    if active_scope() != Some(browser.scope) {
        if let Some(page) = &browser.page { cancel_folder_write(page.tag); }
        return;
    }
    let Some(delta) = browser.page.as_ref().and_then(|page| page_delta(
        page.tag, page.results.as_ref().map(|results| &results.tags), tag,
    )) else {
        return BROWSER.set(Some(browser));
    };
    if delta == 0 && matches!(event, Event::Dismissed) {
        cancel_folder_write(tag);
        return;
    }
    if let Some(editor) = &browser.editor {
        let page_tag = tag - delta;
        if scope_for(place) != Some(browser.scope) { return BROWSER.set(Some(browser)); }
        if delta == BACK && matches!(event, Event::Press) {
            cancel_folder_write(page_tag);
            if let Some(offset) = editor.creation_page { browser.management = Some(FolderPage::List(offset)); }
            browser.editor = None;
            return present(browser);
        }
        if FOLDER_WRITE.get() == Some(page_tag) && !matches!((delta, &event), (SEARCH, Event::Input(_))) {
            return BROWSER.set(Some(browser));
        }
        if delta == SAVE_SELECTION && matches!(event, Event::Press) && editor.selection.changed() {
            return save_selection(browser, page_tag).await;
        }
        return if selection_event(&mut browser, delta, event) { present(browser) }
            else { BROWSER.set(Some(browser)) };
    }
    let editing_name = matches!(browser.management, Some(FolderPage::Name { .. } | FolderPage::CreateSelection(_) | FolderPage::NameLocal(_)));
    let searching = browser.management.is_none() && browser.selection.is_none();
    let (delta, event) = match (delta, event) {
        (SEARCH, Event::Input(value)) if searching => {
            browser.search_draft = bounded_draft(&value);
            let refresh = browser.page.as_mut().filter(|_| browser.live_search)
                .and_then(|page| page.refresh.request(page.tag).then_some(page.tag));
            BROWSER.set(Some(browser));
            if let Some(page) = refresh { defer(REFRESH_RESULTS, u64::from(page)); }
            return;
        }
        (NAME, Event::Input(value)) if editing_name => {
            browser.name_draft = bounded_draft(&value);
            return BROWSER.set(Some(browser));
        }
        (SEARCH_NOW, Event::Press) if searching => return refresh_search_panel(browser),
        (SAVE_NAME, Event::Press) if editing_name => {
            let Some(value) = browser.name_draft.clone() else {
                toast("Le nom du dossier GIF est trop long.");
                return BROWSER.set(Some(browser));
            };
            (NAME, Event::Submit(value))
        }
        other => other,
    };
    if let Some(folder_page) = browser.management {
        if (matches!(folder_page, FolderPage::ImportPaste | FolderPage::ImportChoose(_) | FolderPage::ImportConfirm(_)
            | FolderPage::Backup(_) | FolderPage::Reset(_) | FolderPage::Move { .. } | FolderPage::MoveConfirm { .. }
            | FolderPage::Information(_) | FolderPage::ConfirmMissingRemoval { .. } | FolderPage::CreateSelection(_)
            | FolderPage::SaveLocal(_) | FolderPage::NameLocal(_) | FolderPage::RemoveLocal(_)
            | FolderPage::AddFavorite { .. } | FolderPage::Name { gif: Some(_), .. })
            || matches!(delta, OPEN_BACKUP | OPEN_RESET | CREATE_WITH_GIFS))
            && scope_for(place) != Some(browser.scope) {
            return BROWSER.set(Some(browser));
        }
        let page_tag = tag - delta;
        if FOLDER_WRITE.get() == Some(page_tag) {
            if delta == BACK && matches!(event, Event::Press) { cancel_folder_write(page_tag); }
            else { return BROWSER.set(Some(browser)); }
        }
        if matches!(folder_page, FolderPage::MoveConfirm { .. }) && delta == SAVE_MOVE && matches!(event, Event::Press) {
            return save_move(browser, page_tag).await;
        }
        match (folder_page, delta, &event) {
            (FolderPage::Reset(None), BACK, Event::Press) => return,
            (FolderPage::Reset(offset), CONFIRM_RESET, Event::Press) => return confirm_folder_reset(browser, offset),
            (FolderPage::Information(offset), REFRESH_FOLDER_INFO, Event::Press) => {
                return refresh_folder_information(browser, page_tag, offset).await;
            }
            (FolderPage::ConfirmMissingRemoval { offset, entry }, REMOVE_MISSING, Event::Press) => {
                return remove_missing(browser, page_tag, offset, entry).await;
            }
            _ => {}
        }
        let favorite = match (folder_page, delta, &event) {
            (FolderPage::AddFavorite { gif, .. }, SAVE_ARRANGEMENT, Event::Press)
                if !browser.pending_folders.is_empty() => Some(gif),
            (FolderPage::Name { gif: Some(gif), .. }, NAME, Event::Submit(_)) => Some(gif),
            _ => None,
        };
        if let Some(gif) = favorite {
            return save_favorite_folder(browser, page_tag, folder_page, delta, event, gif).await;
        }
        if folder_event(&mut browser, folder_page, delta, event) { present(browser); }
        else { BROWSER.set(Some(browser)); }
        return;
    }
    match (delta, event) {
        (SEARCH, Event::Submit(value)) if searching => {
            browser.search_draft = bounded_draft(&value);
            return refresh_search_panel(browser);
        }
        (TOGGLE_INSERT_ON_CLICK, Event::Toggled(on)) if searching && scope_for(place) == Some(browser.scope) => {
            browser.insert_on_click = on && browser.scope.can_insert();
        }
        (FOLDERS, Event::Press) if browser.selection.is_none() => browser.management = Some(FolderPage::List(0)),
        (SHOW_ALL, Event::Press) if browser.selection.is_none() && browser.folder.is_some() => {
            browser.folder = None;
            browser.reset_search();
        }
        (OPEN_FOLDER_INFO, Event::Press) if searching && browser.folder.is_some() && scope_for(place) == Some(browser.scope) => {
            browser.management = Some(FolderPage::Information(0));
        }
        (EDIT_SELECTION, Event::Press) if browser.selection.is_none() && browser.native_count != 0 && scope_for(place) == Some(browser.scope) => {
            browser.editor = browser.selected_folder().map(|folder| Editor {
                selection: Selection::new(folder, browser.native_favorites(), browser.mode),
                creation_page: None,
            });
        }
        (RENAME, Event::Press) if browser.selection.is_none() && browser.folder.is_some() => {
            browser.begin_folder_name(browser.folder, None);
        }
        (DELETE, Event::Press) if browser.selection.is_none() && browser.folder.is_some() =>
            browser.management = browser.folder.map(FolderPage::Delete),
        (EXPORT, Event::Press) if browser.selection.is_none() && browser.folder.is_some() => {
            copy_folder(browser, tag - delta).await;
            return;
        }
        (COPY_FAVORITES, Event::Press) if searching && browser.folder.is_none() && scope_for(place) == Some(browser.scope) => {
            let scope = browser.scope;
            BROWSER.set(Some(browser));
            return copy_favorites(scope).await;
        }
        (ARRANGE, Event::Press) if browser.folders.is_some() => {
            browser.management = browser.selection.filter(|&gif| gif < browser.native_count)
                .map(|gif| FolderPage::AddFavorite { gif, offset: 0 });
        }
        (OPEN_REMOVE_SAVED, Event::Press) if scope_for(place) == Some(browser.scope) => {
            browser.management = browser.selection
                .filter(|&index| browser.collection.get(index).is_some_and(|gif| {
                    browser.selected_folder().is_some_and(|folder| folder.is_saved(gif.url()))
                })).map(FolderPage::RemoveLocal);
        }
        (MOVE, Event::Press) if scope_for(place) == Some(browser.scope) => {
            if let Some(gif) = browser.selection.filter(|&index| browser.can_move(index)) {
                browser.management = Some(FolderPage::Move { gif, offset: 0 });
            }
        }
        (PREVIOUS, Event::Press) if browser.selection.is_none() => browser.offset = browser.offset.saturating_sub(browser.page_size()),
        (NEXT, Event::Press) if browser.selection.is_none() && browser.offset + browser.page_size() < browser.matches.len() => {
            browser.offset += browser.page_size();
        }
        (BACK, Event::Press) if browser.selection.is_some() => browser.selection = None,
        (row, Event::Press) if browser.selection.is_none() && (FIRST_ROW..FIRST_ROW + browser.page_size() as u32).contains(&row) => {
            let Some(index) = browser.matches.get(browser.offset + (row - FIRST_ROW) as usize).copied()
                else { return BROWSER.set(Some(browser)); };
            if browser.insert_on_click && browser.scope.can_insert() { return insert_favorite(browser, index, place); }
            browser.selection = Some(index);
        }
        (INSERT, Event::Press) => {
            let Some(index) = browser.selection else { return BROWSER.set(Some(browser)); };
            return insert_favorite(browser, index, place);
        }
        (action @ (COPY | OPEN_PREVIEW), Event::Press) => {
            let Some(gif) = browser.selection.map(|index| &browser.collection[index]) else { return BROWSER.set(Some(browser)); };
            match action {
                COPY => { copy(gif.url()); toast("Lien du GIF copié."); }
                OPEN_PREVIEW => {
                    if let Some(url) = gif.preview_url() && open_url(url).is_err() {
                        toast("Impossible d’ouvrir l’aperçu du GIF.");
                    }
                }
                _ => {}
            }
            return BROWSER.set(Some(browser));
        }
        _ => return BROWSER.set(Some(browser)),
    }
    present(browser);
}

struct MidnightcordFavoriteGifSearch;

#[sunbird_sdk::plugin(
    grants: [discord_read],
    platform: "desktop",
    description: "Recherche, dossiers et export des favoris depuis le sélecteur GIF et les réglages natifs de Discord.",
    version: "0.1.0",
    author: "Midnightcord",
    enabled: false,
    min_sunbird: "2026.12.11.0121",
)]
impl Plugin for MidnightcordFavoriteGifSearch {
    async fn init() -> Result<(), String> {
        define(&[
            Spec {
                key: PICKER_BUTTON.to_owned(), title: "Afficher la recherche dans le sélecteur GIF".to_owned(),
                description: None, kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
            },
            Spec {
                key: PICKER_FOLDERS_BUTTON.to_owned(), title: "Afficher les dossiers dans le sélecteur GIF".to_owned(),
                description: None, kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
            },
            Spec {
                key: PICKER_FOLDER_ACTION.to_owned(), title: "Afficher le rangement dans le menu des GIF".to_owned(),
                description: None, kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
            },
            Spec {
                key: PICKER_SAVE_ACTION.to_owned(), title: "Enregistrer un GIF dans un dossier depuis son menu".to_owned(),
                description: Some("Fonctionne aussi pour les GIF qui ne sont pas dans tes favoris Discord.".to_owned()),
                kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
            },
            Spec {
                key: PICKER_COPY_ACTION.to_owned(), title: "Afficher la copie de lien dans le menu des GIF".to_owned(),
                description: None, kind: Kind::Switch(SwitchSpec { default: false, holds: None }),
            },
            Spec {
                key: MODE.to_owned(), title: "Rechercher dans".to_owned(), description: None,
                kind: Kind::Select(Select {
                    options: [("url", Mode::Url), ("path", Mode::Path), ("hostandpath", Mode::HostAndPath)].into_iter().map(|(value, mode)| {
                        Choice { value: value.to_owned(), label: mode.label().to_owned() }
                    }).collect(),
                    default: "hostandpath".to_owned(),
                }),
            },
            Spec {
                key: PREVIEWS.to_owned(), title: "Afficher les aperçus dans les résultats GIF".to_owned(),
                description: Some("Sunbird peut demander un accord avant d’afficher les GIF de certains hébergeurs.".to_owned()),
                kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
            },
            Spec {
                key: LIVE_SEARCH.to_owned(), title: "Rechercher pendant la saisie".to_owned(),
                description: None, kind: Kind::Switch(SwitchSpec { default: true, holds: None }),
            },
            Spec {
                key: INSERT_ON_CLICK.to_owned(), title: "Insérer au clic dans les résultats GIF".to_owned(),
                description: Some("Clique sur un résultat pour insérer le GIF dans le brouillon. Désactive « Insérer au clic » dans la recherche pour rouvrir les fiches.".to_owned()),
                kind: Kind::Switch(SwitchSpec { default: false, holds: None }),
            },
            Spec {
                key: FOLDER_SORT.to_owned(), title: "Trier les dossiers GIF par".to_owned(),
                description: None, kind: Kind::Select(Select {
                    options: [
                        ("stored", "Ordre d’enregistrement"), ("name", "Nom"),
                        ("created", "Date de création"), ("modified", "Dernière modification"),
                    ].into_iter().map(|(value, label)| Choice { value: value.to_owned(), label: label.to_owned() }).collect(),
                    default: "stored".to_owned(),
                }),
            },
            Spec {
                key: FOLDER_DESCENDING.to_owned(), title: "Inverser le tri des dossiers GIF".to_owned(),
                description: None, kind: Kind::Switch(SwitchSpec { default: false, holds: None }),
            },
            Spec {
                key: OPEN_BUTTON.to_owned(), title: "Parcourir mes GIF favoris".to_owned(),
                description: None, kind: Kind::Button(None),
            },
            Spec {
                key: FOLDERS_BUTTON.to_owned(), title: "Mes dossiers GIF".to_owned(),
                description: None, kind: Kind::Button(None),
            },
            Spec {
                key: EXPORT_BUTTON.to_owned(), title: "Copier tous les liens favoris…".to_owned(),
                description: Some("Exporte les liens publics des GIF favoris en texte, un par ligne.".to_owned()),
                kind: Kind::Button(None),
            },
            Spec {
                key: RESET_BUTTON.to_owned(), title: "Supprimer tous les dossiers GIF…".to_owned(),
                description: None, kind: Kind::Button(None),
            },
        ]);
        picker_buttons();
        picker_gif_actions();
        Ok(())
    }

    async fn setting_changed(key: String, _value: Value) {
        if matches!(key.as_str(), PICKER_BUTTON | PICKER_FOLDERS_BUTTON | PICKER_FOLDER_ACTION | MODE | PREVIEWS
            | PICKER_SAVE_ACTION | LIVE_SEARCH | INSERT_ON_CLICK | FOLDER_SORT | FOLDER_DESCENDING) { close(); }
        if matches!(key.as_str(), PICKER_BUTTON | PICKER_FOLDERS_BUTTON) { picker_buttons(); }
        if matches!(key.as_str(), PICKER_FOLDER_ACTION | PICKER_SAVE_ACTION | PICKER_COPY_ACTION) { picker_gif_actions(); }
    }

    async fn setting_pressed(key: String) {
        match key.as_str() {
            OPEN_BUTTON => browse(None, OpenView::Results).await,
            FOLDERS_BUTTON => browse(None, OpenView::Folders).await,
            RESET_BUTTON => open_folder_reset(),
            EXPORT_BUTTON => match active_scope() {
                Some(scope) => copy_favorites(scope).await,
                None => toast("Compte Discord actif indisponible."),
            },
            _ => {}
        }
    }

    async fn ui_event(tag: u32, event: Event, place: Place) {
        if matches!(event, Event::Press) {
            let account = current_user();
            let destination = PICKER.with_borrow(|buttons|
                buttons.iter().find_map(|button| button.shortcut.pressed(tag, account)));
            if let Some(destination) = destination {
                let view = match destination {
                    Destination::Search => OpenView::Results,
                    Destination::Folders => OpenView::Folders,
                };
                return browse(Some(place), view).await;
            }
        }
        dispatch(tag, event, place).await;
    }

    async fn deferred(tag: u32, ticket: u64) {
        if tag != REFRESH_RESULTS { return; }
        let Ok(requested) = u32::try_from(ticket) else { return; };
        sleep(SEARCH_DELAY_MS).await;
        let Some(mut browser) = BROWSER.take() else { return; };
        if active_scope() != Some(browser.scope) { return; }
        if browser.page.as_mut().is_some_and(|page| page.tag == requested && page.refresh.finish(requested)) {
            return refresh_search_panel(browser);
        }
        BROWSER.set(Some(browser));
    }

    async fn gif_action(tag: u32, gif: PickedGif) {
        let place = current_place();
        let Some(scope) = scope_for(place) else { return; };
        let destination = PICKER_ACTIONS.with_borrow(|actions|
            actions.iter().find_map(|action| action.shortcut.pressed(tag, Some(scope.account()))));
        match destination {
            Some(GifActionDestination::Arrange) if scope.can_insert() => {
                if search::canonical_public_url(&gif.url).is_none() {
                    return toast("Ce GIF ne figure pas dans les favoris du compte actif.");
                }
                browse(Some(place), OpenView::PickerFavorite(&gif.url)).await;
            }
            Some(GifActionDestination::SaveLocal) if scope.can_insert() => {
                let Some(gif) = Gif::from_picker(&gif.url, gif.src.as_deref(), gif.width, gif.height) else {
                    return toast("Ce GIF n’a pas de lien public compatible.");
                };
                browse(Some(place), OpenView::PickerSave(gif)).await;
            }
            Some(GifActionDestination::CopyLink) => {
                let Some(url) = search::canonical_public_url(&gif.url) else {
                    return toast("Ce GIF n’a pas de lien public compatible.");
                };
                copy(&url);
                toast("Lien du GIF copié.");
            }
            _ => {}
        }
    }

    async fn account_switched(_user: u64) {
        close();
        picker_buttons();
        picker_gif_actions();
    }
}
