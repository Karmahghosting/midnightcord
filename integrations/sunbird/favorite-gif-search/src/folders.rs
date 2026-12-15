/*
 * Local folders in the native favorites picker.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::search::{self, Gif};
use std::{cmp::Ordering, collections::{BTreeSet, HashMap, HashSet}};

pub const MAX_STORAGE_BYTES: usize = 512 * 1024;
pub const MAX_IMPORT_BYTES: usize = MAX_STORAGE_BYTES * 2;
const MAX_FOLDERS: usize = 24;
pub const MAX_GIFS: usize = 1_000;
const MAX_NAME: usize = 64;
const MAX_SOURCE_FOLDERS: usize = 100;
const MAX_DATE_MS: u64 = 8_640_000_000_000_000;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Folders(pub Vec<Folder>);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folder {
    pub name: String,
    pub urls: Vec<String>,
    dates: Dates,
    saved: Vec<Gif>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Dates {
    created: Option<u64>,
    modified: Option<u64>,
}

#[derive(Clone, Copy, Default)]
pub enum SortBy {
    #[default]
    Stored,
    Name,
    Created,
    Modified,
}

impl SortBy {
    pub fn from_setting(value: &str) -> Self {
        match value {
            "name" => Self::Name,
            "created" => Self::Created,
            "modified" => Self::Modified,
            _ => Self::Stored,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportedFolder {
    pub folder: Folder,
    pub skipped: usize,
}

pub struct FolderImportPlan {
    pub after: Folders,
    pub first: usize,
    pub skipped: usize,
}

pub struct Selection {
    original: Folder,
    added: Vec<String>,
    removed: HashSet<String>,
    query: String,
    pub input: Option<String>,
    pub matching: Vec<usize>,
    pub offset: usize,
    pub selected_only: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    Duplicate,
    Full,
    FolderChanged,
    FavoritesChanged,
    FavoritePresent,
}

#[cfg(target_arch = "wasm32")]
impl Error {
    pub fn label(self) -> &'static str {
        match self {
            Self::Invalid => "Entrée du dossier GIF invalide.",
            Self::Duplicate => "Un dossier GIF porte déjà ce nom.",
            Self::Full => "La limite des dossiers GIF de ce compte est atteinte.",
            Self::FolderChanged => "Ce dossier a changé. Rouvre-le avant de modifier sa sélection.",
            Self::FavoritesChanged => "Certains GIF sélectionnés ne figurent plus dans les favoris Discord. Vérifie ta sélection.",
            Self::FavoritePresent => "Ce GIF est de nouveau dans tes favoris Discord. Le dossier n’a pas changé.",
        }
    }
}

fn name(input: &str) -> Option<String> {
    if input.len() > MAX_NAME * 4 {
        return None;
    }
    let value = input.trim();
    if value.is_empty() || value.encode_utf16().take(MAX_NAME + 1).count() > MAX_NAME
        || input.chars().any(search::unsafe_text)
    {
        return None;
    }
    Some(value.to_owned())
}

fn quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for ch in value.chars() {
        if matches!(ch, '\\' | '"') {
            quoted.push('\\');
        }
        quoted.push(ch);
    }
    quoted.push('"');
    quoted
}

impl Dates {
    fn valid(value: u64) -> Option<u64> {
        (1..=MAX_DATE_MS).contains(&value).then_some(value)
    }

    fn from_json(row: &serde_json::Value) -> Self {
        let date = |key| row.get(key).and_then(serde_json::Value::as_u64).and_then(Self::valid);
        let created = date("createdAt");
        let modified = date("lastUpdated").map(|updated| updated.max(created.unwrap_or(0)));
        Self { created, modified }
    }

    fn new(now: u64) -> Self {
        let time = Self::valid(now);
        Self { created: time, modified: time }
    }

    fn update(&mut self, now: u64) {
        if let Some(now) = Self::valid(now) {
            self.modified = Some(now.max(self.last_change().unwrap_or(0)));
        }
    }

    fn last_change(self) -> Option<u64> {
        self.modified.or(self.created)
    }

    fn json_fields(self) -> String {
        let mut fields = String::new();
        if let Some(created) = self.created { fields.push_str(&format!(r#","createdAt":{created}"#)); }
        if let Some(modified) = self.modified { fields.push_str(&format!(r#","lastUpdated":{modified}"#)); }
        fields
    }
}

pub fn read_import(raw: &str, account: u64) -> Result<Vec<ImportedFolder>, Error> {
    if account == 0 || raw.is_empty() || raw.len() > MAX_IMPORT_BYTES { return Err(Error::Invalid); }
    let value: serde_json::Value = serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| Error::Invalid)?;
    let classic = value.get("dataStore");
    let collections = value.get("collections");
    match (classic, collections) {
        (None, Some(collections)) => {
            let rows = collections.as_array().ok_or(Error::Invalid)?;
            if rows.len() > MAX_SOURCE_FOLDERS { return Err(Error::Full); }
            rows.iter().map(|row| {
                if row.get("type").and_then(serde_json::Value::as_str) != Some("Category") { return Err(Error::Invalid); }
                let raw_name = row.get("name").and_then(serde_json::Value::as_str).ok_or(Error::Invalid)?;
                let folder_name = name(raw_name.strip_prefix("gc:").unwrap_or(raw_name)).ok_or(Error::Invalid)?;
                let gifs = row.get("gifs").and_then(serde_json::Value::as_array).ok_or(Error::Invalid)?;
                read_collection(folder_name, Dates::from_json(row), gifs)
            }).collect()
        }
        (Some(classic), None) => {
            let entries = classic.as_array().ok_or(Error::Invalid)?;
            let key = format!("midnightcord-gif-folders-v1:{account}");
            let mut matching = entries.iter().filter_map(serde_json::Value::as_array)
                .filter(|entry| entry.first().and_then(serde_json::Value::as_str) == Some(key.as_str()));
            let entry = matching.next().filter(|entry| entry.len() == 2).ok_or(Error::Invalid)?;
            if matching.next().is_some() || entry[1].get("version").and_then(serde_json::Value::as_u64) != Some(1) { return Err(Error::Invalid); }
            let rows = entry[1].get("folders").and_then(serde_json::Value::as_array).ok_or(Error::Invalid)?;
            if rows.len() > MAX_SOURCE_FOLDERS { return Err(Error::Full); }
            let mut ids = HashSet::new();
            rows.iter().map(|row| {
                let id = row.get("id").and_then(serde_json::Value::as_str).filter(|id| {
                    (1..=128).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
                }).ok_or(Error::Invalid)?;
                if !ids.insert(id) { return Err(Error::Invalid); }
                let folder_name = row.get("name").and_then(serde_json::Value::as_str).and_then(name).ok_or(Error::Invalid)?;
                let urls = row.get("urls").and_then(serde_json::Value::as_array).ok_or(Error::Invalid)?;
                if urls.iter().any(|url| !url.is_string()) { return Err(Error::Invalid); }
                let mut imported = read_imported_folder(folder_name, Dates::from_json(row), urls.len(), urls.iter().map(serde_json::Value::as_str))?;
                imported.folder.saved = read_saved(row, &imported.folder.urls)?;
                Ok(imported)
            }).collect()
        }
        _ => Err(Error::Invalid),
    }
}

fn read_imported_folder<'a>(
    name: String, dates: Dates, count: usize, urls: impl Iterator<Item = Option<&'a str>>
) -> Result<ImportedFolder, Error> {
    if count > MAX_GIFS { return Err(Error::Full); }
    let mut seen = HashSet::new();
    let urls: Vec<_> = urls.flatten().filter_map(search::canonical_public_url)
        .filter(|url| seen.insert(url.clone())).collect();
    let skipped = count - urls.len();
    Ok(ImportedFolder { folder: Folder { name, urls, dates, saved: Vec::new() }, skipped })
}

fn read_collection(name: String, dates: Dates, rows: &[serde_json::Value]) -> Result<ImportedFolder, Error> {
    let urls = rows.iter().map(|row| row.get("url").and_then(serde_json::Value::as_str));
    let mut imported = read_imported_folder(name, dates, rows.len(), urls)?;
    let mut media = HashMap::new();
    for gif in rows.iter().filter_map(|row| {
        Gif::from_collection(
            row.get("url")?.as_str()?,
            row.get("src").and_then(serde_json::Value::as_str),
            row.get("width")?.as_u64()?,
            row.get("height")?.as_u64()?,
        )
    }) {
        media.entry(gif.url().to_owned()).or_insert(gif);
    }
    imported.folder.saved = imported.folder.urls.iter().filter_map(|url| media.remove(url)).collect();
    Ok(imported)
}

fn read_saved(row: &serde_json::Value, urls: &[String]) -> Result<Vec<Gif>, Error> {
    let Some(rows) = row.get("savedGifs") else { return Ok(Vec::new()); };
    let rows = rows.as_array().ok_or(Error::Invalid)?;
    if rows.len() > urls.len() { return Err(Error::Invalid); }
    let members: HashSet<_> = urls.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    rows.iter().map(|row| {
        let url = row.get("url").and_then(serde_json::Value::as_str).ok_or(Error::Invalid)?;
        if !members.contains(url) || !seen.insert(url) { return Err(Error::Invalid); }
        let src = row.get("src").and_then(serde_json::Value::as_str);
        let dimension = |key| row.get(key).and_then(serde_json::Value::as_u64)
            .and_then(|value| u32::try_from(value).ok()).ok_or(Error::Invalid);
        Gif::from_picker(url, src, dimension("width")?, dimension("height")?).ok_or(Error::Invalid)
    }).collect()
}

impl Folders {
    pub fn sorted_indices(&self, sort: SortBy, descending: bool) -> Vec<usize> {
        let mut indices: Vec<_> = (0..self.0.len()).collect();
        let ordered = |ordering: Ordering| if descending { ordering.reverse() } else { ordering };
        let by_date = |left: Option<u64>, right: Option<u64>| match (left, right) {
            (Some(left), Some(right)) => ordered(left.cmp(&right)),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        };
        indices.sort_by(|&left, &right| {
            let a = &self.0[left];
            let b = &self.0[right];
            match sort {
                SortBy::Stored => ordered(left.cmp(&right)),
                SortBy::Name => ordered(a.name.to_lowercase().cmp(&b.name.to_lowercase())),
                SortBy::Created => by_date(a.dates.created, b.dates.created),
                SortBy::Modified => by_date(a.dates.last_change(), b.dates.last_change()),
            }
        });
        indices
    }

    pub fn read(raw: &str) -> Result<Self, Error> {
        if raw.len() > MAX_STORAGE_BYTES { return Err(Error::Full); }
        let value: serde_json::Value = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
        if value.get("version").and_then(serde_json::Value::as_u64) != Some(1) { return Err(Error::Invalid); }
        let rows = value.get("folders").and_then(serde_json::Value::as_array).ok_or(Error::Invalid)?;
        if rows.len() > MAX_FOLDERS { return Err(Error::Full); }
        let folders: Result<Vec<_>, _> = rows.iter().map(|row| {
            let name = row.get("name").and_then(serde_json::Value::as_str).ok_or(Error::Invalid)?.to_owned();
            let urls = row.get("urls").and_then(serde_json::Value::as_array).ok_or(Error::Invalid)?;
            if urls.len() > MAX_GIFS { return Err(Error::Full); }
            let urls: Option<Vec<_>> = urls.iter().map(|url| url.as_str().map(str::to_owned)).collect();
            let urls = urls.ok_or(Error::Invalid)?;
            let saved = read_saved(row, &urls)?;
            Ok(Folder { name, urls, dates: Dates::from_json(row), saved })
        }).collect();
        Self::from_storage(folders?)
    }

    pub fn from_storage(rows: Vec<Folder>) -> Result<Self, Error> {
        if rows.len() > MAX_FOLDERS {
            return Err(Error::Full);
        }
        let mut names = HashSet::new();
        for folder in &rows {
            if name(&folder.name).as_deref() != Some(&folder.name) {
                return Err(Error::Invalid);
            }
            if !names.insert(folder.name.to_lowercase()) {
                return Err(Error::Duplicate);
            }
            if folder.urls.len() > MAX_GIFS {
                return Err(Error::Full);
            }
            let mut urls = HashSet::new();
            if folder.urls.iter().any(|url| !search::normalized_public_url(url) || !urls.insert(url.as_str())) {
                return Err(Error::Invalid);
            }
            let mut saved = HashSet::new();
            if folder.saved.iter().any(|gif| !urls.contains(gif.url()) || !saved.insert(gif.url())) {
                return Err(Error::Invalid);
            }
        }
        Ok(Self(rows))
    }

    fn checked_name(&self, input: &str, except: Option<usize>) -> Result<String, Error> {
        let value = name(input).ok_or(Error::Invalid)?;
        let key = value.to_lowercase();
        if self.0.iter().enumerate().any(|(index, folder)| Some(index) != except && folder.name.to_lowercase() == key) {
            return Err(Error::Duplicate);
        }
        Ok(value)
    }

    pub fn create(&mut self, input: &str, initial: Option<&str>, now: u64) -> Result<usize, Error> {
        let mut folder = self.draft(input)?;
        if initial.is_some_and(|url| !search::normalized_public_url(url)) {
            return Err(Error::Invalid);
        }
        folder.urls.extend(initial.map(str::to_owned));
        folder.dates = Dates::new(now);
        let index = self.0.len();
        self.0.push(folder);
        Ok(index)
    }

    pub fn draft(&self, input: &str) -> Result<Folder, Error> {
        if self.0.len() >= MAX_FOLDERS {
            return Err(Error::Full);
        }
        let name = self.checked_name(input, None)?;
        Ok(Folder { name, urls: Vec::new(), dates: Dates::default(), saved: Vec::new() })
    }

    pub fn save_gif(&mut self, index: usize, gif: Gif, now: u64) -> Result<(), Error> {
        let folder = self.0.get_mut(index).ok_or(Error::FolderChanged)?;
        folder.save_gif(gif, now)
    }

    pub fn create_with_gif(&mut self, input: &str, gif: Gif, now: u64) -> Result<usize, Error> {
        let mut folder = self.draft(input)?;
        folder.dates = Dates::new(now);
        folder.save_gif(gif, now)?;
        let index = self.0.len();
        self.0.push(folder);
        Ok(index)
    }

    pub fn remove_saved(&mut self, index: usize, url: &str, now: u64) -> Result<(), Error> {
        let folder = self.0.get_mut(index).ok_or(Error::FolderChanged)?;
        if !folder.is_saved(url) { return Err(Error::FolderChanged); }
        folder.urls.retain(|entry| entry != url);
        folder.saved.retain(|entry| entry.url() != url);
        folder.dates.update(now);
        Ok(())
    }

    pub fn create_selected(&mut self, draft: &Selection, current: &[Gif], now: u64) -> Result<usize, Error> {
        if !draft.original.urls.is_empty() || draft.added.is_empty() {
            return Err(Error::Invalid);
        }
        let mut folder = self.draft(draft.name())?;
        draft.verify(current)?;
        folder.urls.clone_from(&draft.added);
        folder.dates = Dates::new(now);
        let index = self.0.len();
        self.0.push(folder);
        Ok(index)
    }

    pub fn plan_import(&self, incoming: &[ImportedFolder]) -> Result<FolderImportPlan, Error> {
        let first = self.0.len();
        if incoming.is_empty() { return Err(Error::Invalid); }
        if first + incoming.len() > MAX_FOLDERS { return Err(Error::Full); }
        let mut after = self.clone();
        for incoming in incoming {
            let mut folder = incoming.folder.clone();
            if after.checked_name(&folder.name, None) == Err(Error::Duplicate) {
                let available = (2..=MAX_FOLDERS + 1).find_map(|index| {
                    let suffix = format!(" ({index})");
                    let mut remaining = MAX_NAME - suffix.len();
                    let prefix: String = folder.name.chars().take_while(|character| {
                        if character.len_utf16() > remaining { false }
                        else { remaining -= character.len_utf16(); true }
                    }).collect();
                    after.checked_name(&format!("{}{suffix}", prefix.trim_end()), None).ok()
                }).ok_or(Error::Duplicate)?;
                folder.name = available;
            }
            after.0.push(folder);
        }
        let after = Folders::from_storage(after.0)?;
        after.to_storage()?;
        Ok(FolderImportPlan { after, first, skipped: incoming.iter().map(|row| row.skipped).sum() })
    }

    pub fn rename(&mut self, index: usize, input: &str, now: u64) -> Result<(), Error> {
        let value = self.checked_name(input, Some(index))?;
        let folder = self.0.get_mut(index).ok_or(Error::Invalid)?;
        if folder.name != value {
            folder.name = value;
            folder.dates.update(now);
        }
        Ok(())
    }

    pub fn remove(&mut self, index: usize) -> Result<(), Error> {
        if index >= self.0.len() {
            return Err(Error::Invalid);
        }
        self.0.remove(index);
        Ok(())
    }

    pub fn clear(&mut self) -> Result<(), Error> {
        if self.0.is_empty() { return Err(Error::Invalid); }
        self.0.clear();
        Ok(())
    }

    pub fn counts(&self) -> (usize, usize) {
        (self.0.len(), self.0.iter().map(|folder| folder.urls.len()).sum())
    }

    pub fn remove_missing(&mut self, folder: usize, url: &str, native: &[Gif], now: u64) -> Result<(), Error> {
        let folder = self.0.get_mut(folder).ok_or(Error::FolderChanged)?;
        let index = folder.urls.iter().position(|saved| saved == url).ok_or(Error::FolderChanged)?;
        if folder.is_saved(url) || native.iter().any(|gif| gif.url() == url) { return Err(Error::FavoritePresent); }
        folder.urls.remove(index);
        folder.dates.update(now);
        Ok(())
    }

    pub fn toggle(&mut self, index: usize, url: &str, now: u64) -> Result<(), Error> {
        if !search::normalized_public_url(url) {
            return Err(Error::Invalid);
        }
        let folder = self.0.get_mut(index).ok_or(Error::Invalid)?;
        if let Some(at) = folder.urls.iter().position(|saved| saved == url) {
            folder.urls.remove(at);
            folder.saved.retain(|gif| gif.url() != url);
        } else {
            if folder.urls.len() >= MAX_GIFS {
                return Err(Error::Full);
            }
            folder.urls.push(url.to_owned());
        }
        folder.dates.update(now);
        Ok(())
    }

    pub fn arrange_gif(&mut self, url: &str, changes: &BTreeSet<usize>, current: &[Gif], now: u64) -> Result<(), Error> {
        if changes.is_empty() || !search::normalized_public_url(url) { return Err(Error::Invalid); }
        if !current.iter().any(|gif| gif.url() == url) { return Err(Error::FavoritesChanged); }
        for &index in changes {
            let folder = self.0.get(index).ok_or(Error::FolderChanged)?;
            if !folder.can_toggle(url) { return Err(Error::Full); }
        }
        for &index in changes {
            self.toggle(index, url, now)?;
        }
        Ok(())
    }

    pub fn apply_selection(&mut self, index: usize, selection: &Selection, current: &[Gif], now: u64) -> Result<(), Error> {
        let folder = self.0.get_mut(index).ok_or(Error::FolderChanged)?;
        if folder != &selection.original {
            return Err(Error::FolderChanged);
        }
        selection.verify(current)?;
        folder.urls.retain(|url| !selection.removed.contains(url));
        folder.saved.retain(|gif| !selection.removed.contains(gif.url()));
        folder.urls.extend(selection.added.iter().cloned());
        if selection.changed() { folder.dates.update(now); }
        Ok(())
    }

    pub fn move_gif(&mut self, source: usize, target: usize, url: &str, current: &[Gif], now: u64) -> Result<(), Error> {
        self.move_entry(source, target, url, Some(current), now)
    }

    pub fn move_saved(&mut self, source: usize, target: usize, url: &str, now: u64) -> Result<(), Error> {
        self.move_entry(source, target, url, None, now)
    }

    fn move_entry(&mut self, source: usize, target: usize, url: &str, current: Option<&[Gif]>, now: u64) -> Result<(), Error> {
        if source == target { return Err(Error::Invalid); }
        let origin = self.0.get(source).ok_or(Error::FolderChanged)?;
        let destination = self.0.get(target).ok_or(Error::FolderChanged)?;
        let position = origin.urls.iter().position(|saved| saved == url).ok_or(Error::FolderChanged)?;
        let local = origin.saved.iter().find(|saved| saved.url() == url);
        match current {
            Some(favorites) if !favorites.iter().any(|gif| gif.url() == url) => return Err(Error::FavoritesChanged),
            None if local.is_none() => return Err(Error::FolderChanged),
            _ => {}
        }
        let append = !destination.urls.iter().any(|saved| saved == url);
        if append && destination.urls.len() >= MAX_GIFS { return Err(Error::Full); }
        if let Some(gif) = local.cloned() {
            if !destination.is_saved(url) { self.0[target].save_gif(gif, now)?; }
            self.0[source].saved.retain(|gif| gif.url() != url);
        } else if append {
            self.0[target].urls.push(url.to_owned());
            self.0[target].dates.update(now);
        }
        self.0[source].urls.remove(position);
        self.0[source].dates.update(now);
        Ok(())
    }

    pub fn to_datastore_backup(&self, account: u64) -> Result<String, Error> {
        if account < 10_000_000_000_000_000 || self.0.is_empty() { return Err(Error::Invalid); }
        let folders: Vec<_> = self.0.iter().enumerate().map(|(index, folder)| {
            let mut row = serde_json::json!({
                "id": format!("sunbird-{index}"),
                "name": folder.name,
                "urls": folder.urls,
                "createdAt": folder.dates.created,
                "lastUpdated": folder.dates.modified,
            });
            if !folder.saved.is_empty() { row["savedGifs"] = folder.saved_json(); }
            row
        }).collect();
        let key = format!("midnightcord-gif-folders-v1:{account}");
        let backup = serde_json::json!({ "dataStore": [[key, { "version": 1, "folders": folders, "bindings": [] }]] }).to_string();
        if backup.len() > MAX_IMPORT_BYTES { return Err(Error::Full); }
        Ok(backup)
    }

    pub fn to_storage(&self) -> Result<String, Error> {
        let parts = self.0.iter().map(|folder| {
            let urls = folder.urls.iter().map(|url| quote(url)).collect::<Vec<_>>().join(",");
            let saved = if folder.saved.is_empty() { String::new() } else { format!(r#","savedGifs":{}"#, folder.saved_json()) };
            format!(r#"{{"name":{},"urls":[{urls}]{}}}"#, quote(&folder.name), folder.dates.json_fields() + &saved)
        }).collect::<Vec<_>>().join(",");
        let text = format!(r#"{{"version":1,"folders":[{parts}]}}"#);
        if text.len() > MAX_STORAGE_BYTES {
            return Err(Error::Full);
        }
        Ok(text)
    }
}

impl Selection {
    pub fn new(folder: &Folder, gifs: &[Gif], mode: search::Mode) -> Self {
        Self {
            original: folder.clone(), added: Vec::new(), removed: HashSet::new(),
            query: String::new(), input: Some(String::new()), matching: search::results(gifs, "", mode),
            offset: 0, selected_only: false,
        }
    }

    pub fn len(&self) -> usize { self.original.urls.len() - self.removed.len() + self.added.len() }

    pub fn name(&self) -> &str { &self.original.name }

    pub fn changed(&self) -> bool { !self.added.is_empty() || !self.removed.is_empty() }

    pub fn contains(&self, url: &str) -> bool {
        !self.removed.contains(url) && self.original.urls.iter().chain(&self.added).any(|item| item == url)
    }

    fn verify(&self, current: &[Gif]) -> Result<(), Error> {
        let native: HashSet<_> = current.iter().map(Gif::url).collect();
        if self.added.iter().chain(&self.removed).any(|url| !native.contains(url.as_str())) {
            return Err(Error::FavoritesChanged);
        }
        Ok(())
    }

    pub fn refresh_draft(&mut self, current: &[Gif], mode: search::Mode) {
        let available: HashSet<_> = current.iter().map(Gif::url).collect();
        self.added.retain(|url| available.contains(url.as_str()));
        self.offset = 0;
        self.refresh(current, mode);
    }

    fn refresh(&mut self, gifs: &[Gif], mode: search::Mode) {
        let mut matching = search::results(gifs, &self.query, mode);
        if self.selected_only { matching.retain(|&index| self.contains(gifs[index].url())); }
        self.matching = matching;
    }

    pub fn search(&mut self, value: &str, gifs: &[Gif], mode: search::Mode) -> bool {
        let Some(query) = search::query(value) else { return false; };
        self.query = query;
        self.input = Some(value.to_owned());
        self.offset = 0;
        self.refresh(gifs, mode);
        true
    }

    pub fn toggle_selected_only(&mut self, gifs: &[Gif], mode: search::Mode) {
        self.selected_only = !self.selected_only;
        self.offset = 0;
        self.refresh(gifs, mode);
    }

    pub fn toggle_row(&mut self, row: usize, page_size: usize, gifs: &[Gif], mode: search::Mode) -> Result<(), Error> {
        if row >= page_size { return Err(Error::Invalid); }
        let gif = self.matching.get(self.offset + row).and_then(|&index| gifs.get(index)).ok_or(Error::Invalid)?;
        let url = gif.url();
        if self.contains(url) {
            if let Some(position) = self.added.iter().position(|item| item == url) {
                self.added.remove(position);
            } else {
                self.removed.insert(url.to_owned());
            }
        } else {
            if self.len() >= MAX_GIFS { return Err(Error::Full); }
            if !self.removed.remove(url) { self.added.push(url.to_owned()); }
        }
        if self.selected_only {
            self.refresh(gifs, mode);
            let last = (self.matching.len().div_ceil(page_size).saturating_sub(1)) * page_size;
            self.offset = self.offset.min(last);
        }
        Ok(())
    }
}

impl Folder {
    pub fn is_saved(&self, url: &str) -> bool { self.saved.iter().any(|gif| gif.url() == url) }

    #[cfg(target_arch = "wasm32")]
    pub fn saved_count(&self) -> usize { self.saved.len() }

    fn save_gif(&mut self, gif: Gif, now: u64) -> Result<(), Error> {
        if let Some(existing) = self.saved.iter_mut().find(|existing| existing.url() == gif.url()) {
            if *existing != gif {
                *existing = gif;
                self.dates.update(now);
            }
            return Ok(());
        }
        if !self.urls.iter().any(|url| url == gif.url()) {
            if self.urls.len() == MAX_GIFS { return Err(Error::Full); }
            self.urls.push(gif.url().to_owned());
        }
        self.saved.push(gif);
        self.dates.update(now);
        Ok(())
    }

    fn saved_json(&self) -> serde_json::Value {
        serde_json::Value::Array(self.saved.iter().map(|gif| {
            let (width, height) = gif.dimensions();
            serde_json::json!({ "url": gif.url(), "src": gif.preview_url(), "width": width, "height": height })
        }).collect())
    }

    pub fn append_saved(&self, visible: &mut Vec<Gif>) {
        let native: HashSet<_> = visible.iter().map(Gif::url).collect();
        let missing: Vec<_> = self.saved.iter().filter(|gif| !native.contains(gif.url())).cloned().collect();
        visible.extend(missing);
    }

    #[cfg(target_arch = "wasm32")]
    pub fn created_at(&self) -> Option<u64> { self.dates.created }

    #[cfg(target_arch = "wasm32")]
    pub fn modified_at(&self) -> Option<u64> { self.dates.last_change() }

    pub fn missing_indices(&self, native: &[Gif]) -> Vec<usize> {
        let available: HashSet<_> = native.iter().chain(&self.saved).map(Gif::url).collect();
        self.urls.iter().enumerate().filter_map(|(index, url)| {
            (!available.contains(url.as_str())).then_some(index)
        }).collect()
    }

    pub fn can_toggle(&self, url: &str) -> bool {
        self.urls.len() < MAX_GIFS || self.urls.iter().any(|saved| saved == url)
    }

    pub fn visible_results(&self, gifs: &[Gif], indices: &mut Vec<usize>) {
        let urls: HashSet<_> = self.urls.iter().map(String::as_str).collect();
        indices.retain(|&index| gifs.get(index).is_some_and(|gif| urls.contains(gif.url())));
    }

    pub fn to_gif_collections(&self, favorites: &[Gif]) -> Option<String> {
        let members: HashSet<_> = self.urls.iter().map(String::as_str).collect();
        let mut exported = HashSet::new();
        let visible: Vec<_> = favorites.iter().chain(&self.saved).filter_map(|gif| {
            if !members.contains(gif.url()) { return None; }
            let preview = gif.share_preview()?;
            exported.insert(gif.url()).then_some((gif.url(), preview))
        }).collect();
        let (_, (cover_url, _, _, cover_format)) = *visible.last()?;
        let rows = visible.into_iter().enumerate().map(|(index, (url, (src, width, height, format)))| {
            format!(r#"{{"id":"gc-item:{index}","url":{},"src":{},"width":{width},"height":{height},"format":{format}}}"#,
                quote(url), quote(src))
        }).collect::<Vec<_>>().join(",");
        let text = format!(r#"{{"collections":[{{"type":"Category","name":{},"src":{},"format":{cover_format},"gifs":[{rows}]{}}}]}}"#,
            quote(&format!("gc:{}", self.name)), quote(cover_url), self.dates.json_fields());
        (text.len() <= MAX_IMPORT_BYTES).then_some(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NO_DATE: u64 = 0;

    fn gif(leaf: &str) -> Gif {
        let link = format!("https://example.com/{leaf}");
        Gif::new(&link, "https://gif.fxtwitter.com/tweet_video/Test.webp", 720, 480).unwrap()
    }

    #[test]
    fn picker_gifs_stay_visible_after_reload_and_round_trip_through_an_account_backup() {
        let account = 100_000_000_000_000_001;
        let mut folders = Folders::default();
        let native = gif("already-starred");
        let added = gif("shared-dog");
        let index = folders.create_with_gif("Chiens", added.clone(), 42).unwrap();
        let reference = folders.create("Autre", Some(added.url()), 43).unwrap();
        let stored = Folders::read(&folders.to_storage().unwrap()).unwrap();
        assert_eq!(stored, folders);

        let mut visible = vec![native];
        stored.0[index].append_saved(&mut visible);
        let mut results = search::results(&visible, "dog", search::Mode::Path);
        stored.0[index].visible_results(&visible, &mut results);
        assert_eq!(results, vec![1]);
        assert_eq!(visible[1], added);
        assert!(stored.0[index].missing_indices(&[]).is_empty());
        assert_eq!(stored.0[reference].missing_indices(&[]), vec![0]);
        assert!(stored.0[index].to_gif_collections(&[]).unwrap().contains(added.url()));

        let backup = stored.to_datastore_backup(account).unwrap();
        let imported = read_import(&backup, account).unwrap();
        assert_eq!(imported[index].folder, stored.0[index]);
        assert!(read_import(&backup, account + 1).is_err());
    }

    #[test]
    fn saving_or_removing_a_picked_gif_does_not_change_other_folder_memberships() {
        let mut folders = Folders::default();
        let selected = gif("selected");
        let first = folders.create("Premier", Some(selected.url()), 42).unwrap();
        let second = folders.create("Autre", Some(selected.url()), 42).unwrap();
        folders.save_gif(first, selected.clone(), 43).unwrap();
        folders.save_gif(first, selected.clone(), 44).unwrap();
        let mut visible = vec![selected.clone()];
        folders.0[first].append_saved(&mut visible);
        assert_eq!(visible, vec![selected.clone()]);
        assert_eq!(folders.0[first].urls.len(), 1);
        assert_eq!(folders.0[first].dates.modified, Some(43));

        assert_eq!(folders.remove_missing(first, selected.url(), &[], 45), Err(Error::FavoritePresent));
        folders.remove_saved(first, selected.url(), 46).unwrap();
        assert!(folders.0[first].urls.is_empty());
        assert!(folders.0[first].saved.is_empty());
        assert_eq!(folders.0[second].urls, vec![selected.url()]);
        assert_eq!(visible[0], selected);
    }

    #[test]
    fn picked_gif_storage_rejects_bad_links_and_ignores_unapproved_preview_origins() {
        let link = "https://tenor.com/view/dog";
        assert!(Gif::from_picker("https://127.0.0.1/a", None, 1, 1).is_none());
        assert!(Gif::from_picker("https://cdn.discordapp.com/attachments/1/2/private.gif?ex=3&is=4&hm=secret", None, 1, 1).is_none());
        let approved = Gif::from_picker(link, Some("https://internal.example/dog.gif"), u32::MAX, 42).unwrap();
        assert!(approved.preview_url().is_none());
        assert_eq!(approved.dimensions(), (16_384, 42));
        let orphan = r#"{"version":1,"folders":[{"name":"Chiens","urls":["https://tenor.com/view/cat"],"savedGifs":[{"url":"https://tenor.com/view/dog","width":42,"height":42}]}]}"#;
        assert_eq!(Folders::read(orphan), Err(Error::Invalid));
    }

    #[test]
    fn folders_are_named_and_duplicate_safe() {
        let mut folders = Folders::default();
        assert_eq!(folders.create(" Chats ", None, NO_DATE), Ok(0));
        assert_eq!(folders.create("chats", None, NO_DATE), Err(Error::Duplicate));
        assert_eq!(folders.create("Sal\u{202e}on", None, NO_DATE), Err(Error::Invalid));
        assert_eq!(folders.rename(0, "Chats \"mignons\"", NO_DATE), Ok(()));
        assert_eq!(folders.to_storage().unwrap(), r#"{"version":1,"folders":[{"name":"Chats \"mignons\"","urls":[]}]}"#);
        assert_eq!(Folders::read(&folders.to_storage().unwrap()), Ok(folders));
    }

    #[test]
    fn restores_classic_data_store_only_for_the_exact_account_and_keeps_absent_favorites() {
        let account = 1_234_567_890_123_456_789;
        let first = gif("alpha");
        let absent = gif("absent");
        let key = format!("midnightcord-gif-folders-v1:{account}");
        let backup = serde_json::json!({
            "dataStore": [
                ["OtherPlugin", { "key": "other" }],
                [key, { "version": 1, "folders": [{
                    "id": "classic-id", "name": "Cats",
                    "urls": [
                        first.url(), "http://example.com/unsafe",
                        "https://cdn.discordapp.com/attachments/1/2/file.gif?hm=xyz",
                        absent.url(), "HTTPS://example.COM/alpha#duplicate"
                    ]
                }], "bindings": [{ "unsafeData": "private-token" }] }]
            ]
        });
        let folders = read_import(&backup.to_string(), account).unwrap();
        assert_eq!(folders[0].folder.urls, [first.url(), absent.url()]);
        assert_eq!(folders[0].skipped, 3);
        assert_eq!(read_import(&backup.to_string(), account + 1), Err(Error::Invalid));
        let mut duplicate = backup.clone();
        duplicate["dataStore"].as_array_mut().unwrap().push(backup["dataStore"][1].clone());
        assert_eq!(read_import(&duplicate.to_string(), account), Err(Error::Invalid));

        let mut local = Folders::default();
        local.create("cats", None, NO_DATE).unwrap();
        let plan = local.plan_import(&folders).unwrap();
        assert_eq!((plan.first, plan.skipped), (1, 3));
        assert_eq!(plan.after.0[1].name, "Cats (2)");
        assert_eq!(local.0.len(), 1);
        let raw = plan.after.to_storage().unwrap();
        assert!(!raw.contains("private-token"));
        let restored = Folders::read(&raw).unwrap();
        let only_first = [first];
        let mut results = vec![0];
        restored.0[1].visible_results(&only_first, &mut results);
        assert_eq!(results, [0]);
        let favorites = [absent];
        restored.0[1].visible_results(&favorites, &mut results);
        assert_eq!(results, [0]);
    }

    #[test]
    fn imports_multiple_gif_collections_and_supports_large_native_folders() {
        let account = 1_234_567_890_123_456_789;
        let gifs: Vec<_> = (0..400).map(|id| serde_json::json!({
            "url": format!("https://example.com/gif/{id}"),
            "src": "https://example.test/untrusted"
        })).collect();
        let backup = serde_json::json!({ "collections": [
            { "type": "Category", "name": "gc:Archive", "gifs": gifs },
            { "type": "Category", "name": "gc:Vide", "gifs": [] }
        ] });
        let selected = read_import(&backup.to_string(), account).unwrap();
        let restored = Folders::default().plan_import(&selected).unwrap().after;
        assert_eq!(restored.0[0].name, "Archive");
        assert_eq!(restored.0[0].urls.len(), 400);
        assert!(restored.0[1].urls.is_empty());
        let storage = restored.to_storage().unwrap();
        assert!(!storage.contains("untrusted"));
        assert_eq!(Folders::read(&storage), Ok(restored));
        assert_eq!(read_import(&" ".repeat(MAX_IMPORT_BYTES + 1), account), Err(Error::Invalid));

        let mut local = Folders::default();
        for id in 0..MAX_FOLDERS - 1 { local.create(&format!("Dossier {id}"), None, NO_DATE).unwrap(); }
        assert!(matches!(local.plan_import(&selected), Err(Error::Full)));
        assert_eq!(local.0.len(), MAX_FOLDERS - 1);
        assert!(local.plan_import(&selected[..1]).is_ok());
    }

    #[test]
    fn classic_collection_items_with_public_media_are_visible_without_a_discord_favorite() {
        let account = 1_234_567_890_123_456_789;
        let image = "https://tenor.com/view/sunset-cat-33";
        let preview = "https://media.tenor.com/V18CdgaqAAAC/sunset-cat.gif";
        let video = "https://giphy.com/gifs/dog-1234";
        let video_preview = "https://media2.giphy.com/media/abcd1234/giphy.mp4";
        let link = "https://example.com/gif/without-preview";
        let data = serde_json::json!({ "collections": [{
            "type": "Category", "name": "gc:Animaux", "format": 1, "src": preview,
            "gifs": [
                { "url": image, "src": "https://other.example/untrusted.gif", "width": 320, "height": 180 },
                { "id": "gc-item:1", "url": video, "src": video_preview,
                    "width": 160, "height": 80 },
                { "id": "gc-item:2", "url": format!("{image}#duplicate"), "src": preview, "width": 480, "height": 240 },
                { "url": link }
            ]
        }] }).to_string();
        assert_eq!(read_import(&data, 0), Err(Error::Invalid));
        let parsed = read_import(&data, account).unwrap();
        assert_eq!(parsed[0].skipped, 1);
        let folders = Folders::default().plan_import(&parsed).unwrap().after;
        let storage = folders.to_storage().unwrap();
        assert!(!storage.contains("untrusted"));
        let restored = Folders::read(&storage).unwrap();
        let folder = &restored.0[0];
        assert_eq!(folder.urls, [image, video, link]);
        assert_eq!(folder.missing_indices(&[]), [2]);
        let mut visible = Vec::new();
        folder.append_saved(&mut visible);
        assert_eq!(visible.iter().map(Gif::url).collect::<Vec<_>>(), [image, video]);
        assert_eq!(visible[0].thumbnail(144, 96).unwrap().url, preview);
        assert!(visible[1].thumbnail(144, 96).is_none());
        assert_eq!(visible[1].preview_url(), Some(video_preview));
        assert_eq!(search::results(&visible, "dog", search::Mode::Path), [1]);

        let exported = folder.to_gif_collections(&[]).unwrap();
        let exported_items = read_import(&exported, account).unwrap();
        assert_eq!(exported_items[0].folder.saved, visible);
    }

    #[test]
    fn unsupported_previews_remain_references_and_attachment_links_are_discarded() {
        let base = "https://tenor.com/view";
        let signed = "https://cdn.discordapp.com/attachments/111/222/private.gif?ex=aaa&is=bbb&hm=secret";
        let data = serde_json::json!({ "collections": [{
            "type": "Category", "name": "gc:Filtré",
            "src": "https://untrusted.example/cover.gif",
            "gifs": [
                { "url": format!("{base}/outside"), "src": "https://cdn.attacker.com/file.gif", "width": 320, "height": 180 },
                { "url": format!("{base}/param"), "src": "https://media.tenor.com/V18CdgaqAAAC/cat.gif?redirect=https://localhost", "width": 320, "height": 180 },
                { "url": format!("{base}/tracked"), "src": "https://media2.giphy.com/media/v1.Y2lkYXQ/abcd1234/giphy.gif?cid=abc&rid=giphy.gif&ct=g", "width": 320, "height": 180 },
                { "url": format!("{base}/oversize"), "src": "https://media.tenor.com/V18CdgaqAAAC/cat.gif", "width": 4000, "height": 3000 },
                { "url": format!("{base}/missing-size"), "src": "https://media.tenor.com/V18CdgaqAAAC/cat.gif" },
                { "url": format!("{base}/private"), "src": signed, "width": 320, "height": 180, "channelId": "111", "attachmentId": "222" },
                { "url": signed, "src": signed, "width": 320, "height": 180 }
            ]
        }] }).to_string();
        let parsed = read_import(&data, 1_234_567_890_123_456_789).unwrap();
        assert_eq!(parsed[0].skipped, 1);
        let storage = Folders::default().plan_import(&parsed).unwrap().after.to_storage().unwrap();
        let restored = Folders::read(&storage).unwrap();
        assert_eq!(restored.0[0].missing_indices(&[]), [0, 1, 2, 3, 4, 5]);
        assert!(restored.0[0].saved.is_empty());
        for field in ["savedGifs", "cdn.attacker.com", "localhost", "private.gif", "secret", "attachmentId", "untrusted.example", "Y2lkYXQ", "cid=abc"] {
            assert!(!storage.contains(field));
        }
    }

    #[test]
    fn selecting_an_individual_favorite_never_changes_other_folders() {
        let mut folders = Folders::default();
        let alpha = gif("alpha");
        let bravo = gif("bravo");
        folders.create("Premier", Some(alpha.url()), NO_DATE).unwrap();
        folders.create("Second", Some(bravo.url()), NO_DATE).unwrap();
        folders.toggle(1, alpha.url(), NO_DATE).unwrap();
        folders.toggle(0, alpha.url(), NO_DATE).unwrap();
        assert_eq!(folders.0[1].urls, vec![bravo.url(), alpha.url()]);
        folders.remove(0).unwrap();
        assert_eq!(folders.0[0].name, "Second");
    }

    #[test]
    fn bulk_selection_keeps_changes_across_search_and_pages_until_saved_once() {
        let mode = search::Mode::Path;
        let gif_rows = [gif("cat-one"), gif("dog-one"), gif("cat-two"), gif("dog-two")];
        let missing = gif("removed-from-discord-before-opening");
        let folder = Folder {
            name: "Animaux".into(), urls: vec![gif_rows[0].url().into(), missing.url().into(), gif_rows[3].url().into()],
            dates: Dates::default(), saved: Vec::new(),
        };
        let other = Folder { name: "Autre".into(), urls: vec![gif_rows[1].url().into()], dates: Dates::default(), saved: Vec::new() };
        let mut stored = Folders::from_storage(vec![folder.clone(), other.clone()]).unwrap();
        let mut selection = Selection::new(&folder, &gif_rows, mode);
        assert_eq!(selection.len(), 3);
        assert!(!selection.changed());

        selection.toggle_row(0, 2, &gif_rows, mode).unwrap();
        selection.toggle_row(1, 2, &gif_rows, mode).unwrap();
        selection.offset = 2;
        selection.toggle_row(0, 2, &gif_rows, mode).unwrap();
        assert_eq!(selection.toggle_row(2, 2, &gif_rows, mode), Err(Error::Invalid));
        assert!(selection.search("dog", &gif_rows, mode));
        assert_eq!(selection.matching, [1, 3]);
        assert_eq!(selection.offset, 0);
        assert!(!selection.search("dog\ninvalid", &gif_rows, mode));
        assert_eq!(selection.matching, [1, 3]);
        selection.toggle_row(1, 2, &gif_rows, mode).unwrap();
        selection.toggle_selected_only(&gif_rows, mode);
        assert_eq!(selection.matching, [1]);
        assert!(selection.contains(missing.url()));
        assert_eq!(selection.len(), 3);
        assert_eq!(stored.0, [folder, other.clone()]);

        let reordered = [gif("dog-two"), gif("cat-two"), gif("cat-one"), gif("dog-one")];
        stored.apply_selection(0, &selection, &reordered, NO_DATE).unwrap();
        assert_eq!(stored.0[0].urls, [missing.url(), gif_rows[1].url(), gif_rows[2].url()]);
        assert_eq!(stored.0[1], other);
        assert_eq!(stored.apply_selection(0, &selection, &reordered, NO_DATE), Err(Error::FolderChanged));
    }

    #[test]
    fn a_new_selection_keeps_the_folder_unwritten_until_every_favorite_is_verified() {
        let mut folders = Folders::default();
        let original = [gif("chat"), gif("chien"), gif("oiseau")];
        let mode = search::Mode::Path;
        let draft = folders.draft(" Animaux ").unwrap();
        let mut selection = Selection::new(&draft, &original, mode);
        assert_eq!(folders.counts(), (0, 0));
        assert_eq!(folders.create_selected(&selection, &original, 150), Err(Error::Invalid));
        selection.toggle_row(0, 2, &original, mode).unwrap();
        selection.offset = 2;
        selection.toggle_row(0, 2, &original, mode).unwrap();
        assert_eq!(selection.len(), 2);
        let mut complete = folders.clone();
        let index = complete.create_selected(&selection, &original, 170).unwrap();
        assert_eq!(complete.0[index].urls, [original[0].url(), original[2].url()]);
        assert_eq!(complete.counts(), (1, 2));

        let refreshed = [gif("chat"), gif("chien")];
        assert_eq!(folders.create_selected(&selection, &refreshed, 200), Err(Error::FavoritesChanged));
        assert_eq!(folders.counts(), (0, 0));
        selection.refresh_draft(&refreshed, mode);
        assert!(selection.contains(refreshed[0].url()));
        assert_eq!(selection.len(), 1);
        assert_eq!(selection.offset, 0);

        let mut concurrent = folders.clone();
        concurrent.create("animaux", None, 225).unwrap();
        assert_eq!(concurrent.create_selected(&selection, &refreshed, 250), Err(Error::Duplicate));
        assert_eq!(concurrent.counts(), (1, 0));
        let index = folders.create_selected(&selection, &refreshed, 250).unwrap();
        assert_eq!(folders.0[index].name, "Animaux");
        assert_eq!(folders.0[index].urls, [refreshed[0].url()]);
        assert_eq!(folders.0[index].dates, Dates::new(250));
        assert_eq!(Folders::read(&folders.to_storage().unwrap()).unwrap(), folders);
    }

    #[test]
    fn bulk_selection_rejects_stale_native_membership_and_changed_folder_atomically() {
        let mode = search::Mode::Url;
        let edit_snapshot = [gif("original"), gif("to-add")];
        let folder = Folder { name: "Exemple".into(), urls: vec![edit_snapshot[0].url().into()], dates: Dates::default(), saved: Vec::new() };
        let mut stored = Folders::from_storage(vec![folder.clone()]).unwrap();
        let mut selection = Selection::new(&folder, &edit_snapshot, mode);
        selection.toggle_row(0, 2, &edit_snapshot, mode).unwrap();
        selection.toggle_row(1, 2, &edit_snapshot, mode).unwrap();

        for missing in [[gif("original")], [gif("to-add")], [gif("to-add-but-different-url")]] {
            assert_eq!(stored.apply_selection(0, &selection, &missing, NO_DATE), Err(Error::FavoritesChanged));
            assert_eq!(stored.0[0], folder);
        }
        stored.rename(0, "Modifié ailleurs", NO_DATE).unwrap();
        let renamed = stored.clone();
        assert_eq!(stored.apply_selection(0, &selection, &edit_snapshot, NO_DATE), Err(Error::FolderChanged));
        assert_eq!(stored, renamed);
    }

    #[test]
    fn selected_only_clamps_the_page_and_undo_preserves_folder_order() {
        let mode = search::Mode::Path;
        let gif_rows = [gif("alpha"), gif("bravo"), gif("charlie")];
        let folder = Folder { name: "Exemple".into(), urls: gif_rows.iter().map(|gif| gif.url().into()).collect(), dates: Dates::default(), saved: Vec::new() };
        let mut selection = Selection::new(&folder, &gif_rows, mode);
        selection.toggle_selected_only(&gif_rows, mode);
        selection.offset = 2;
        selection.toggle_row(0, 2, &gif_rows, mode).unwrap();
        assert_eq!(selection.matching, [0, 1]);
        assert_eq!(selection.offset, 0);
        selection.toggle_selected_only(&gif_rows, mode);
        selection.offset = 2;
        selection.toggle_row(0, 2, &gif_rows, mode).unwrap();
        assert!(!selection.changed());
        let mut stored = Folders::from_storage(vec![folder.clone()]).unwrap();
        stored.apply_selection(0, &selection, &gif_rows, NO_DATE).unwrap();
        assert_eq!(stored.0[0], folder);
    }

    #[test]
    fn bulk_selection_capacity_includes_saved_references_missing_from_discord() {
        let mode = search::Mode::Path;
        let urls: Vec<_> = (0..MAX_GIFS).map(|id| format!("https://example.com/{id}")).collect();
        let folder = Folder { name: "Plein".into(), urls, dates: Dates::default(), saved: Vec::new() };
        let available = [gif("0"), gif("new")];
        let mut selection = Selection::new(&folder, &available, mode);
        assert_eq!(selection.toggle_row(1, 2, &available, mode), Err(Error::Full));
        assert_eq!(selection.len(), MAX_GIFS);
        assert!(!selection.changed());

        selection.toggle_row(0, 2, &available, mode).unwrap();
        selection.toggle_row(1, 2, &available, mode).unwrap();
        let mut stored = Folders::from_storage(vec![folder.clone()]).unwrap();
        stored.apply_selection(0, &selection, &available, NO_DATE).unwrap();
        assert_eq!(&stored.0[0].urls[..MAX_GIFS - 1], &folder.urls[1..]);
        assert_eq!(stored.0[0].urls.last().unwrap(), available[1].url());
    }

    #[test]
    fn exporting_a_folder_uses_only_exact_present_favorites() {
        let alpha = gif("alpha");
        let bravo = gif("bravo");
        let absent = gif("absent");
        let unsupported = Gif::new("https://example.com/unsupported", "", 0, 0).unwrap();
        let folder = Folder {
            name: "Sélection".to_owned(), urls: vec![alpha.url().to_owned(), absent.url().to_owned(), unsupported.url().to_owned()],
            dates: Dates::default(), saved: Vec::new(),
        };
        let export = folder.to_gif_collections(&[bravo, alpha, unsupported]).unwrap();
        assert!(export.contains(r#""type":"Category","name":"gc:Sélection""#));
        assert!(export.contains(r#""url":"https://example.com/alpha","src":"https://gif.fxtwitter.com/tweet_video/Test.webp""#));
        assert!(!export.contains("bravo"));
        assert!(!export.contains("absent"));
        assert!(!export.contains("unsupported"));
        assert_eq!(folder.urls.len(), 3);
        let imported = read_import(&export, 1_234_567_890_123_456_789).unwrap();
        assert_eq!(imported[0].folder.name, "Sélection");
        assert_eq!(imported[0].folder.urls, ["https://example.com/alpha"]);
    }

    #[test]
    fn removes_only_the_requested_absent_reference_in_the_original_folder_order() {
        let current = [gif("visible"), gif("similar")];
        let first = gif("unavailable");
        let another = gif("another-absent");
        let mut folders = Folders::default();
        let index = folders.create("Premier", Some(first.url()), 100).unwrap();
        folders.toggle(index, current[0].url(), 110).unwrap();
        folders.toggle(index, another.url(), 120).unwrap();
        let other = folders.create("Autre", Some(first.url()), 100).unwrap();
        assert_eq!(folders.0[index].missing_indices(&current), [0, 2]);
        let baseline = folders.clone();
        assert_eq!(folders.remove_missing(index, current[0].url(), &current, 130), Err(Error::FavoritePresent));
        assert_eq!(folders.remove_missing(index, current[1].url(), &current, 130), Err(Error::FolderChanged));
        assert_eq!(folders.remove_missing(other + 1, first.url(), &current, 130), Err(Error::FolderChanged));
        assert_eq!(folders, baseline);

        folders.remove_missing(index, first.url(), &current, 140).unwrap();
        assert_eq!(folders.0[index].urls, [current[0].url(), another.url()]);
        assert_eq!(folders.0[index].dates.last_change(), Some(140));
        assert_eq!(folders.0[other], baseline.0[other]);
        assert_eq!(folders.0[index].missing_indices(&[]), [0, 1]);
        assert_eq!(folders.0[index].missing_indices(&current), [1]);
    }

    #[test]
    fn moves_a_current_favorite_and_keeps_other_memberships_and_order() {
        let alpha = gif("alpha");
        let bravo = gif("bravo");
        let charlie = gif("charlie");
        let missing = "https://example.com/absent";
        let mut folders = Folders::from_storage(vec![
            Folder { name: "Premier".into(), urls: vec![missing.into(), alpha.url().into()], dates: Dates::default(), saved: Vec::new() },
            Folder { name: "Second".into(), urls: vec![bravo.url().into()], dates: Dates::default(), saved: Vec::new() },
            Folder { name: "Autre".into(), urls: vec![alpha.url().into(), charlie.url().into()], dates: Dates::default(), saved: Vec::new() },
        ]).unwrap();
        let available = [alpha, bravo, charlie];
        let url = available[0].url();
        folders.move_gif(0, 1, url, &available, NO_DATE).unwrap();
        assert_eq!(folders.0[0].urls, [missing]);
        assert_eq!(folders.0[1].urls, [available[1].url(), url]);
        assert_eq!(folders.0[2].urls, [url, available[2].url()]);
        folders.move_gif(1, 2, url, &available, NO_DATE).unwrap();
        assert_eq!(folders.0[1].urls, [available[1].url()]);
        assert_eq!(folders.0[2].urls, [url, available[2].url()]);
    }

    #[test]
    fn moves_a_picked_gif_into_a_folder_and_keeps_its_preview_without_native_favorites() {
        let picked = gif("not-starred");
        let another = gif("next");
        let url = picked.url();
        let mut folders = Folders::default();
        let source = folders.create_with_gif("Premier", picked.clone(), 42).unwrap();
        let target = folders.create("Second", Some(another.url()), 43).unwrap();
        let unrelated = folders.create_with_gif("Autre", picked.clone(), 44).unwrap();

        assert_eq!(folders.move_gif(source, target, url, &[], 45), Err(Error::FavoritesChanged));
        folders.move_saved(source, target, url, 46).unwrap();
        let stored = Folders::read(&folders.to_storage().unwrap()).unwrap();

        assert!(stored.0[source].urls.is_empty());
        assert!(stored.0[source].saved.is_empty());
        assert_eq!(stored.0[target].urls, [another.url(), url]);
        assert_eq!(stored.0[target].saved, [picked.clone()]);
        assert_eq!(stored.0[target].missing_indices(&[]), [0]);
        assert_eq!(stored.0[unrelated].saved, [picked]);
        assert_eq!(stored.0[source].dates.modified, Some(46));
        assert_eq!(stored.0[target].dates.modified, Some(46));
        assert_eq!(stored.0[unrelated].dates.modified, Some(44));
    }

    #[test]
    fn an_existing_reference_gets_local_metadata_and_an_existing_saved_gif_keeps_its_preview() {
        let picked = gif("not-starred");
        let alternate = Gif::from_picker(picked.url(), Some("https://media.tenor.com/abc/alternate.gif"), 320, 180).unwrap();
        let url = picked.url();
        let mut folders = Folders::default();
        let reference = folders.create("Lien", Some(url), 42).unwrap();
        let first = folders.create_with_gif("Premier", picked.clone(), 43).unwrap();
        let second = folders.create_with_gif("Second", alternate.clone(), 44).unwrap();

        folders.move_saved(first, reference, url, 45).unwrap();
        assert_eq!(folders.0[reference].urls, [url]);
        assert_eq!(folders.0[reference].saved, [picked.clone()]);

        folders.move_saved(reference, second, url, 46).unwrap();
        assert!(folders.0[reference].urls.is_empty());
        assert_eq!(folders.0[second].urls, [url]);
        assert_eq!(folders.0[second].saved, [alternate]);
        assert_eq!(folders.0[second].dates.modified, Some(44));
    }

    #[test]
    fn moving_saved_requires_the_exact_local_item_and_checks_capacity_before_removal() {
        let picked = gif("not-starred");
        let url = picked.url();
        let mut folders = Folders::default();
        let source = folders.create_with_gif("Source", picked.clone(), 42).unwrap();
        let reference = folders.create("Lien", Some(url), 43).unwrap();
        let target = folders.create("Plein", None, 44).unwrap();
        folders.0[target].urls = (0..MAX_GIFS).map(|id| format!("https://example.com/{id}")).collect();
        let baseline = folders.clone();

        assert_eq!(folders.move_saved(reference, source, url, 45), Err(Error::FolderChanged));
        assert_eq!(folders.move_saved(source, source, url, 45), Err(Error::Invalid));
        assert_eq!(folders.move_saved(source, 25, url, 45), Err(Error::FolderChanged));
        assert_eq!(folders.move_saved(source, target, url, 45), Err(Error::Full));
        assert_eq!(folders, baseline);
    }

    #[test]
    fn a_rejected_move_leaves_the_source_and_destination_intact() {
        let alpha = gif("alpha");
        let mut folders = Folders::from_storage(vec![
            Folder { name: "Source".into(), urls: vec![alpha.url().into()], dates: Dates::default(), saved: Vec::new() },
            Folder { name: "Plein".into(), urls: (0..MAX_GIFS).map(|id| format!("https://example.com/{id}")).collect(), dates: Dates::default(), saved: Vec::new() },
        ]).unwrap();
        let original = folders.clone();
        assert_eq!(folders.move_gif(0, 0, alpha.url(), std::slice::from_ref(&alpha), NO_DATE), Err(Error::Invalid));
        assert_eq!(folders.move_gif(0, 2, alpha.url(), std::slice::from_ref(&alpha), NO_DATE), Err(Error::FolderChanged));
        assert_eq!(folders.move_gif(0, 1, alpha.url(), &[], NO_DATE), Err(Error::FavoritesChanged));
        assert_eq!(folders.move_gif(0, 1, alpha.url(), std::slice::from_ref(&alpha), NO_DATE), Err(Error::Full));
        assert_eq!(folders, original);
    }

    #[test]
    fn arranging_a_favorite_saves_all_toggled_memberships_and_keeps_other_gifs() {
        let alpha = gif("alpha");
        let bravo = gif("bravo");
        let mut folders = Folders::from_storage(vec![
            Folder { name: "Premier".into(), urls: vec![alpha.url().into(), bravo.url().into()], dates: Dates::default(), saved: Vec::new() },
            Folder { name: "Second".into(), urls: vec![bravo.url().into()], dates: Dates::default(), saved: Vec::new() },
            Folder { name: "Autre".into(), urls: vec![alpha.url().into()], dates: Dates::default(), saved: Vec::new() },
        ]).unwrap();

        folders.arrange_gif(alpha.url(), &BTreeSet::from([0, 1]), std::slice::from_ref(&alpha), NO_DATE).unwrap();

        assert_eq!(folders.0[0].urls, [bravo.url()]);
        assert_eq!(folders.0[1].urls, [bravo.url(), alpha.url()]);
        assert_eq!(folders.0[2].urls, [alpha.url()]);
    }

    #[test]
    fn invalid_arrangements_do_not_change_any_folder() {
        let alpha = gif("alpha");
        let similar = gif("alpha-similar");
        let mut folders = Folders::from_storage(vec![
            Folder { name: "Source".into(), urls: vec![alpha.url().into()], dates: Dates::default(), saved: Vec::new() },
            Folder { name: "Plein".into(), urls: (0..MAX_GIFS).map(|id| format!("https://example.com/{id}")).collect(), dates: Dates::default(), saved: Vec::new() },
        ]).unwrap();
        let original = folders.clone();
        let favorites = std::slice::from_ref(&alpha);

        assert_eq!(folders.arrange_gif(alpha.url(), &BTreeSet::new(), favorites, NO_DATE), Err(Error::Invalid));
        assert_eq!(folders.arrange_gif(alpha.url(), &BTreeSet::from([0, 2]), favorites, NO_DATE), Err(Error::FolderChanged));
        assert_eq!(folders.arrange_gif(alpha.url(), &BTreeSet::from([0, 1]), favorites, NO_DATE), Err(Error::Full));
        assert_eq!(folders.arrange_gif(alpha.url(), &BTreeSet::from([0]), &[similar], NO_DATE), Err(Error::FavoritesChanged));
        assert_eq!(folders, original);
    }

    #[test]
    fn all_folders_backup_round_trips_for_the_same_account_without_team_bindings() {
        let account = 1_234_567_890_123_456_789;
        let alpha = gif("alpha");
        let missing = "https://example.com/absent";
        let mut initial = Folders::default();
        initial.create("Avec liens", Some(alpha.url()), NO_DATE).unwrap();
        initial.toggle(0, missing, NO_DATE).unwrap();
        initial.create("Vide", None, NO_DATE).unwrap();
        let raw = initial.to_datastore_backup(account).unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["dataStore"].as_array().unwrap().len(), 1);
        assert_eq!(value["dataStore"][0][1]["bindings"], serde_json::json!([]));
        assert_eq!(read_import(&raw, account + 1), Err(Error::Invalid));
        let imported = read_import(&raw, account).unwrap();
        assert_eq!(imported.iter().map(|row| row.skipped).sum::<usize>(), 0);
        assert_eq!(Folders::default().plan_import(&imported).unwrap().after, initial);
        assert_eq!(initial.to_datastore_backup(0), Err(Error::Invalid));
    }

    #[test]
    fn an_account_backup_restores_every_folder_after_a_reset() {
        let account = 1_234_567_890_123_456_789;
        let stored = r#"{"version":1,"folders":[{"name":"Absent","urls":["https://example.com/absent"],"createdAt":100,"lastUpdated":125},{"name":"Vide","urls":[]}]}"#;
        let before = Folders::read(stored).unwrap();
        assert_eq!(before.counts(), (2, 1));
        let backup = before.to_datastore_backup(account).unwrap();
        let mut current = before.clone();
        current.clear().unwrap();
        assert_eq!(current.counts(), (0, 0));
        assert_eq!(current.clear(), Err(Error::Invalid));
        assert_eq!(Folders::read(&current.to_storage().unwrap()).unwrap(), Folders::default());
        assert_eq!(read_import(&backup, account + 1), Err(Error::Invalid));
        let imported = read_import(&backup, account).unwrap();
        assert_eq!(current.plan_import(&imported).unwrap().after, before);
    }

    #[test]
    fn sorts_the_original_folder_indices_and_keeps_undated_folders_in_order() {
        let mut folders = Folders::read(
            r#"{"version":1,"folders":[{"name":"Zulu","urls":[]},{"name":"Ancien","urls":[],"createdAt":0}]}"#,
        ).unwrap();
        folders.create("Beta", None, 200).unwrap();
        folders.create("alpha", None, 100).unwrap();
        folders.create("Egalité", None, 100).unwrap();
        folders.rename(3, "alpha mise à jour", 300).unwrap();
        folders.rename(3, "alpha mise à jour", 500).unwrap();
        assert_eq!(folders.sorted_indices(SortBy::from_setting("name"), false), [3, 1, 2, 4, 0]);
        assert_eq!(folders.sorted_indices(SortBy::Name, true), [0, 4, 2, 1, 3]);
        assert_eq!(folders.sorted_indices(SortBy::Created, false), [3, 4, 2, 0, 1]);
        assert_eq!(folders.sorted_indices(SortBy::Created, true), [2, 3, 4, 0, 1]);
        assert_eq!(folders.sorted_indices(SortBy::Modified, true), [3, 2, 4, 0, 1]);
        assert_eq!(folders.sorted_indices(SortBy::from_setting("unknown"), true), [4, 3, 2, 1, 0]);
        assert_eq!(folders.0[3].dates.last_change(), Some(300));
        assert_eq!(Folders::read(&folders.to_storage().unwrap()).unwrap(), folders);
    }

    #[test]
    fn preserves_classic_dates_through_exports_and_updates_only_touched_folders() {
        let account = 1_234_567_890_123_456_789;
        let alpha = gif("alpha");
        let favorites = std::slice::from_ref(&alpha);
        let raw = r#"{"collections":[{"type":"Category","name":"gc:Ancien","gifs":[{"url":"https://example.com/alpha"}],"createdAt":100,"lastUpdated":125}]}"#;
        let input = read_import(raw, account).unwrap();
        let mut folders = Folders::default().plan_import(&input).unwrap().after;
        let target = folders.create("Actuel", None, 150).unwrap();
        let other = folders.create("Inchangé", None, 175).unwrap();
        folders.move_gif(0, target, alpha.url(), favorites, 200).unwrap();
        assert_eq!(folders.0[0].dates, Dates { created: Some(100), modified: Some(200) });
        assert_eq!(folders.0[target].dates, Dates { created: Some(150), modified: Some(200) });
        assert_eq!(folders.0[other].dates, Dates { created: Some(175), modified: Some(175) });
        folders.rename(target, "Actuel renommé", 190).unwrap();
        assert_eq!(folders.0[target].dates.last_change(), Some(200));
        let single = folders.0[target].to_gif_collections(favorites).unwrap();
        assert_eq!(read_import(&single, account).unwrap()[0].folder, folders.0[target]);
        let backup = folders.to_datastore_backup(account).unwrap();
        let restored = Folders::default().plan_import(&read_import(&backup, account).unwrap()).unwrap();
        assert_eq!(restored.after, folders);
    }

    #[test]
    fn rejects_corrupt_stored_lists_and_caps_serialized_bytes() {
        let mut input = Folder { name: "Chats".into(), urls: vec!["https://internal.test/gif".into()], dates: Dates::default(), saved: Vec::new() };
        assert_eq!(Folders::from_storage(vec![input.clone()]), Err(Error::Invalid));
        input.urls = vec!["https://example.com/one".into(); 2];
        assert_eq!(Folders::from_storage(vec![input.clone()]), Err(Error::Invalid));
        input.urls = (0..MAX_GIFS).map(|id| format!("https://example.com/{id}/{}", "x".repeat(900))).collect();
        assert!(matches!(Folders::from_storage(vec![input]).unwrap().to_storage(), Err(Error::Full)));
    }
}
