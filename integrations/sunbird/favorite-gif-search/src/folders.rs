/*
 * Local folders in the native favorites picker.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::search::{self, Gif};
use std::collections::HashSet;

pub const MAX_STORAGE_BYTES: usize = 96 * 1024;
const MAX_FOLDERS: usize = 24;
pub const MAX_GIFS: usize = 128;
const MAX_NAME: usize = 64;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Folders(pub Vec<Folder>);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folder {
    pub name: String,
    pub urls: Vec<String>,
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

impl Folders {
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
        (text.len() <= MAX_STORAGE_BYTES * 2).then_some(text)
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
    }

    #[test]
    fn rejects_corrupt_stored_lists_and_caps_serialized_bytes() {
        let mut input = Folder { name: "Chats".into(), urls: vec!["https://internal.test/gif".into()] };
        assert_eq!(Folders::from_storage(vec![input.clone()]), Err(Error::Invalid));
        input.urls = vec!["https://example.com/one".into(); 2];
        assert_eq!(Folders::from_storage(vec![input.clone()]), Err(Error::Invalid));
        input.urls = (0..128).map(|id| format!("https://example.com/{id}/{}", "x".repeat(900))).collect();
        assert_eq!(Folders::from_storage(vec![input]).unwrap().to_storage(), Err(Error::Full));
    }
}
