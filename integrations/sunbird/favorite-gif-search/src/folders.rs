/*
 * Local folders in the native favorites picker.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::search::{self, Gif};
use std::collections::{BTreeSet, HashSet};

pub const MAX_STORAGE_BYTES: usize = 512 * 1024;
pub const MAX_IMPORT_BYTES: usize = MAX_STORAGE_BYTES * 2;
const MAX_FOLDERS: usize = 24;
pub const MAX_GIFS: usize = 1_000;
const MAX_NAME: usize = 64;
const MAX_SOURCE_FOLDERS: usize = 100;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Folders(pub Vec<Folder>);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folder {
    pub name: String,
    pub urls: Vec<String>,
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
}

#[cfg(target_arch = "wasm32")]
impl Error {
    pub fn label(self) -> &'static str {
        match self {
            Self::Invalid => "Entrée du dossier GIF invalide.",
            Self::Duplicate => "Un dossier GIF porte déjà ce nom.",
            Self::Full => "La limite des dossiers GIF de ce compte est atteinte.",
            Self::FolderChanged => "Ce dossier a changé. Rouvre-le avant de modifier sa sélection.",
            Self::FavoritesChanged => "Certains GIF modifiés ne figurent plus dans les favoris Discord. Rouvre le dossier pour vérifier ta sélection.",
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
                read_imported_folder(folder_name, gifs.len(), gifs.iter().map(|gif| gif.get("url").and_then(serde_json::Value::as_str)))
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
                read_imported_folder(folder_name, urls.len(), urls.iter().map(serde_json::Value::as_str))
            }).collect()
        }
        _ => Err(Error::Invalid),
    }
}

fn read_imported_folder<'a>(
    name: String, count: usize, urls: impl Iterator<Item = Option<&'a str>>
) -> Result<ImportedFolder, Error> {
    if count > MAX_GIFS { return Err(Error::Full); }
    let mut seen = HashSet::new();
    let urls: Vec<_> = urls.flatten().filter_map(search::canonical_public_url)
        .filter(|url| seen.insert(url.clone())).collect();
    let skipped = count - urls.len();
    Ok(ImportedFolder { folder: Folder { name, urls }, skipped })
}

impl Folders {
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
            Ok(Folder { name, urls: urls.ok_or(Error::Invalid)? })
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
            if folder.urls.iter().any(|url| !search::normalized_public_url(url) || !urls.insert(url)) {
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

    pub fn create(&mut self, input: &str, initial: Option<&str>) -> Result<usize, Error> {
        if self.0.len() >= MAX_FOLDERS {
            return Err(Error::Full);
        }
        if initial.is_some_and(|url| !search::normalized_public_url(url)) {
            return Err(Error::Invalid);
        }
        let value = self.checked_name(input, None)?;
        let index = self.0.len();
        self.0.push(Folder { name: value, urls: initial.map(str::to_owned).into_iter().collect() });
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

    pub fn rename(&mut self, index: usize, input: &str) -> Result<(), Error> {
        let value = self.checked_name(input, Some(index))?;
        self.0.get_mut(index).ok_or(Error::Invalid)?.name = value;
        Ok(())
    }

    pub fn remove(&mut self, index: usize) -> Result<(), Error> {
        if index >= self.0.len() {
            return Err(Error::Invalid);
        }
        self.0.remove(index);
        Ok(())
    }

    pub fn toggle(&mut self, index: usize, url: &str) -> Result<(), Error> {
        if !search::normalized_public_url(url) {
            return Err(Error::Invalid);
        }
        let folder = self.0.get_mut(index).ok_or(Error::Invalid)?;
        if let Some(at) = folder.urls.iter().position(|saved| saved == url) {
            folder.urls.remove(at);
        } else {
            if folder.urls.len() >= MAX_GIFS {
                return Err(Error::Full);
            }
            folder.urls.push(url.to_owned());
        }
        Ok(())
    }

    pub fn arrange_gif(&mut self, url: &str, changes: &BTreeSet<usize>, current: &[Gif]) -> Result<(), Error> {
        if changes.is_empty() || !search::normalized_public_url(url) { return Err(Error::Invalid); }
        if !current.iter().any(|gif| gif.url() == url) { return Err(Error::FavoritesChanged); }
        for &index in changes {
            let folder = self.0.get(index).ok_or(Error::FolderChanged)?;
            if !folder.can_toggle(url) { return Err(Error::Full); }
        }
        for &index in changes {
            self.toggle(index, url)?;
        }
        Ok(())
    }

    pub fn apply_selection(&mut self, index: usize, selection: &Selection, current: &[Gif]) -> Result<(), Error> {
        let folder = self.0.get_mut(index).ok_or(Error::FolderChanged)?;
        if folder != &selection.original {
            return Err(Error::FolderChanged);
        }
        let native: HashSet<_> = current.iter().map(Gif::url).collect();
        if selection.added.iter().chain(&selection.removed).any(|url| !native.contains(url.as_str())) {
            return Err(Error::FavoritesChanged);
        }
        folder.urls.retain(|url| !selection.removed.contains(url));
        folder.urls.extend(selection.added.iter().cloned());
        Ok(())
    }

    pub fn move_gif(&mut self, source: usize, target: usize, url: &str, current: &[Gif]) -> Result<(), Error> {
        if source == target { return Err(Error::Invalid); }
        let origin = self.0.get(source).ok_or(Error::FolderChanged)?;
        let destination = self.0.get(target).ok_or(Error::FolderChanged)?;
        let position = origin.urls.iter().position(|saved| saved == url).ok_or(Error::FolderChanged)?;
        if !current.iter().any(|gif| gif.url() == url) { return Err(Error::FavoritesChanged); }
        let append = !destination.urls.iter().any(|saved| saved == url);
        if append && destination.urls.len() >= MAX_GIFS { return Err(Error::Full); }
        if append { self.0[target].urls.push(url.to_owned()); }
        self.0[source].urls.remove(position);
        Ok(())
    }

    pub fn to_datastore_backup(&self, account: u64) -> Result<String, Error> {
        if account < 10_000_000_000_000_000 || self.0.is_empty() { return Err(Error::Invalid); }
        let folders: Vec<_> = self.0.iter().enumerate().map(|(index, folder)| serde_json::json!({
            "id": format!("sunbird-{index}"),
            "name": folder.name,
            "urls": folder.urls,
        })).collect();
        let key = format!("midnightcord-gif-folders-v1:{account}");
        let backup = serde_json::json!({ "dataStore": [[key, { "version": 1, "folders": folders, "bindings": [] }]] }).to_string();
        if backup.len() > MAX_IMPORT_BYTES { return Err(Error::Full); }
        Ok(backup)
    }

    pub fn to_storage(&self) -> Result<String, Error> {
        let parts = self.0.iter().map(|folder| {
            let urls = folder.urls.iter().map(|url| quote(url)).collect::<Vec<_>>().join(",");
            format!(r#"{{"name":{},"urls":[{urls}]}}"#, quote(&folder.name))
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

    pub fn changed(&self) -> bool { !self.added.is_empty() || !self.removed.is_empty() }

    pub fn contains(&self, url: &str) -> bool {
        !self.removed.contains(url) && self.original.urls.iter().chain(&self.added).any(|item| item == url)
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
    pub fn can_toggle(&self, url: &str) -> bool {
        self.urls.len() < MAX_GIFS || self.urls.iter().any(|saved| saved == url)
    }

    pub fn visible_results(&self, gifs: &[Gif], indices: &mut Vec<usize>) {
        let urls: HashSet<_> = self.urls.iter().map(String::as_str).collect();
        indices.retain(|&index| gifs.get(index).is_some_and(|gif| urls.contains(gif.url())));
    }

    pub fn to_gif_collections(&self, favorites: &[Gif]) -> Option<String> {
        let mut selected = search::results(favorites, "", search::Mode::default());
        self.visible_results(favorites, &mut selected);
        let visible: Vec<_> = selected.into_iter().filter_map(|index| {
            let gif = &favorites[index];
            Some((gif.url(), gif.share_preview()?))
        }).collect();
        let (_, (cover_url, _, _, cover_format)) = *visible.last()?;
        let rows = visible.into_iter().enumerate().map(|(index, (url, (src, width, height, format)))| {
            format!(r#"{{"id":"gc-item:{index}","url":{},"src":{},"width":{width},"height":{height},"format":{format}}}"#,
                quote(url), quote(src))
        }).collect::<Vec<_>>().join(",");
        let text = format!(r#"{{"collections":[{{"type":"Category","name":{},"src":{},"format":{cover_format},"gifs":[{rows}]}}]}}"#,
            quote(&format!("gc:{}", self.name)), quote(cover_url));
        (text.len() <= MAX_IMPORT_BYTES).then_some(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gif(leaf: &str) -> Gif {
        let link = format!("https://example.com/{leaf}");
        Gif::new(&link, "https://gif.fxtwitter.com/tweet_video/Test.webp", 720, 480).unwrap()
    }

    #[test]
    fn folders_are_named_and_duplicate_safe() {
        let mut folders = Folders::default();
        assert_eq!(folders.create(" Chats ", None), Ok(0));
        assert_eq!(folders.create("chats", None), Err(Error::Duplicate));
        assert_eq!(folders.create("Sal\u{202e}on", None), Err(Error::Invalid));
        assert_eq!(folders.rename(0, "Chats \"mignons\""), Ok(()));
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
        local.create("cats", None).unwrap();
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
        for id in 0..MAX_FOLDERS - 1 { local.create(&format!("Dossier {id}"), None).unwrap(); }
        assert!(matches!(local.plan_import(&selected), Err(Error::Full)));
        assert_eq!(local.0.len(), MAX_FOLDERS - 1);
        assert!(local.plan_import(&selected[..1]).is_ok());
    }

    #[test]
    fn selecting_an_individual_favorite_never_changes_other_folders() {
        let mut folders = Folders::default();
        let alpha = gif("alpha");
        let bravo = gif("bravo");
        folders.create("Premier", Some(alpha.url())).unwrap();
        folders.create("Second", Some(bravo.url())).unwrap();
        folders.toggle(1, alpha.url()).unwrap();
        folders.toggle(0, alpha.url()).unwrap();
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
        };
        let other = Folder { name: "Autre".into(), urls: vec![gif_rows[1].url().into()] };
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
        stored.apply_selection(0, &selection, &reordered).unwrap();
        assert_eq!(stored.0[0].urls, [missing.url(), gif_rows[1].url(), gif_rows[2].url()]);
        assert_eq!(stored.0[1], other);
        assert_eq!(stored.apply_selection(0, &selection, &reordered), Err(Error::FolderChanged));
    }

    #[test]
    fn bulk_selection_rejects_stale_native_membership_and_changed_folder_atomically() {
        let mode = search::Mode::Url;
        let edit_snapshot = [gif("original"), gif("to-add")];
        let folder = Folder { name: "Exemple".into(), urls: vec![edit_snapshot[0].url().into()] };
        let mut stored = Folders::from_storage(vec![folder.clone()]).unwrap();
        let mut selection = Selection::new(&folder, &edit_snapshot, mode);
        selection.toggle_row(0, 2, &edit_snapshot, mode).unwrap();
        selection.toggle_row(1, 2, &edit_snapshot, mode).unwrap();

        for missing in [[gif("original")], [gif("to-add")], [gif("to-add-but-different-url")]] {
            assert_eq!(stored.apply_selection(0, &selection, &missing), Err(Error::FavoritesChanged));
            assert_eq!(stored.0[0], folder);
        }
        stored.rename(0, "Modifié ailleurs").unwrap();
        let renamed = stored.clone();
        assert_eq!(stored.apply_selection(0, &selection, &edit_snapshot), Err(Error::FolderChanged));
        assert_eq!(stored, renamed);
    }

    #[test]
    fn selected_only_clamps_the_page_and_undo_preserves_folder_order() {
        let mode = search::Mode::Path;
        let gif_rows = [gif("alpha"), gif("bravo"), gif("charlie")];
        let folder = Folder { name: "Exemple".into(), urls: gif_rows.iter().map(|gif| gif.url().into()).collect() };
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
        stored.apply_selection(0, &selection, &gif_rows).unwrap();
        assert_eq!(stored.0[0], folder);
    }

    #[test]
    fn bulk_selection_capacity_includes_saved_references_missing_from_discord() {
        let mode = search::Mode::Path;
        let urls: Vec<_> = (0..MAX_GIFS).map(|id| format!("https://example.com/{id}")).collect();
        let folder = Folder { name: "Plein".into(), urls };
        let available = [gif("0"), gif("new")];
        let mut selection = Selection::new(&folder, &available, mode);
        assert_eq!(selection.toggle_row(1, 2, &available, mode), Err(Error::Full));
        assert_eq!(selection.len(), MAX_GIFS);
        assert!(!selection.changed());

        selection.toggle_row(0, 2, &available, mode).unwrap();
        selection.toggle_row(1, 2, &available, mode).unwrap();
        let mut stored = Folders::from_storage(vec![folder.clone()]).unwrap();
        stored.apply_selection(0, &selection, &available).unwrap();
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
    fn moves_a_current_favorite_and_keeps_other_memberships_and_order() {
        let alpha = gif("alpha");
        let bravo = gif("bravo");
        let charlie = gif("charlie");
        let missing = "https://example.com/absent";
        let mut folders = Folders::from_storage(vec![
            Folder { name: "Premier".into(), urls: vec![missing.into(), alpha.url().into()] },
            Folder { name: "Second".into(), urls: vec![bravo.url().into()] },
            Folder { name: "Autre".into(), urls: vec![alpha.url().into(), charlie.url().into()] },
        ]).unwrap();
        let available = [alpha, bravo, charlie];
        let url = available[0].url();
        folders.move_gif(0, 1, url, &available).unwrap();
        assert_eq!(folders.0[0].urls, [missing]);
        assert_eq!(folders.0[1].urls, [available[1].url(), url]);
        assert_eq!(folders.0[2].urls, [url, available[2].url()]);
        folders.move_gif(1, 2, url, &available).unwrap();
        assert_eq!(folders.0[1].urls, [available[1].url()]);
        assert_eq!(folders.0[2].urls, [url, available[2].url()]);
    }

    #[test]
    fn a_rejected_move_leaves_the_source_and_destination_intact() {
        let alpha = gif("alpha");
        let mut folders = Folders::from_storage(vec![
            Folder { name: "Source".into(), urls: vec![alpha.url().into()] },
            Folder { name: "Plein".into(), urls: (0..MAX_GIFS).map(|id| format!("https://example.com/{id}")).collect() },
        ]).unwrap();
        let original = folders.clone();
        assert_eq!(folders.move_gif(0, 0, alpha.url(), std::slice::from_ref(&alpha)), Err(Error::Invalid));
        assert_eq!(folders.move_gif(0, 2, alpha.url(), std::slice::from_ref(&alpha)), Err(Error::FolderChanged));
        assert_eq!(folders.move_gif(0, 1, alpha.url(), &[]), Err(Error::FavoritesChanged));
        assert_eq!(folders.move_gif(0, 1, alpha.url(), std::slice::from_ref(&alpha)), Err(Error::Full));
        assert_eq!(folders, original);
    }

    #[test]
    fn arranging_a_favorite_saves_all_toggled_memberships_and_keeps_other_gifs() {
        let alpha = gif("alpha");
        let bravo = gif("bravo");
        let mut folders = Folders::from_storage(vec![
            Folder { name: "Premier".into(), urls: vec![alpha.url().into(), bravo.url().into()] },
            Folder { name: "Second".into(), urls: vec![bravo.url().into()] },
            Folder { name: "Autre".into(), urls: vec![alpha.url().into()] },
        ]).unwrap();

        folders.arrange_gif(alpha.url(), &BTreeSet::from([0, 1]), std::slice::from_ref(&alpha)).unwrap();

        assert_eq!(folders.0[0].urls, [bravo.url()]);
        assert_eq!(folders.0[1].urls, [bravo.url(), alpha.url()]);
        assert_eq!(folders.0[2].urls, [alpha.url()]);
    }

    #[test]
    fn invalid_arrangements_do_not_change_any_folder() {
        let alpha = gif("alpha");
        let similar = gif("alpha-similar");
        let mut folders = Folders::from_storage(vec![
            Folder { name: "Source".into(), urls: vec![alpha.url().into()] },
            Folder { name: "Plein".into(), urls: (0..MAX_GIFS).map(|id| format!("https://example.com/{id}")).collect() },
        ]).unwrap();
        let original = folders.clone();
        let favorites = std::slice::from_ref(&alpha);

        assert_eq!(folders.arrange_gif(alpha.url(), &BTreeSet::new(), favorites), Err(Error::Invalid));
        assert_eq!(folders.arrange_gif(alpha.url(), &BTreeSet::from([0, 2]), favorites), Err(Error::FolderChanged));
        assert_eq!(folders.arrange_gif(alpha.url(), &BTreeSet::from([0, 1]), favorites), Err(Error::Full));
        assert_eq!(folders.arrange_gif(alpha.url(), &BTreeSet::from([0]), &[similar]), Err(Error::FavoritesChanged));
        assert_eq!(folders, original);
    }

    #[test]
    fn all_folders_backup_round_trips_for_the_same_account_without_team_bindings() {
        let account = 1_234_567_890_123_456_789;
        let alpha = gif("alpha");
        let missing = "https://example.com/absent";
        let mut initial = Folders::default();
        initial.create("Avec liens", Some(alpha.url())).unwrap();
        initial.toggle(0, missing).unwrap();
        initial.create("Vide", None).unwrap();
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
    fn rejects_corrupt_stored_lists_and_caps_serialized_bytes() {
        let mut input = Folder { name: "Chats".into(), urls: vec!["https://internal.test/gif".into()] };
        assert_eq!(Folders::from_storage(vec![input.clone()]), Err(Error::Invalid));
        input.urls = vec!["https://example.com/one".into(); 2];
        assert_eq!(Folders::from_storage(vec![input.clone()]), Err(Error::Invalid));
        input.urls = (0..MAX_GIFS).map(|id| format!("https://example.com/{id}/{}", "x".repeat(900))).collect();
        assert!(matches!(Folders::from_storage(vec![input]).unwrap().to_storage(), Err(Error::Full)));
    }
}
