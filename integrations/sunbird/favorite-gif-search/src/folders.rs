/*
 * Local folders in the native favorites picker.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

use super::search::{self, Gif};
use std::collections::HashSet;

pub const MAX_STORAGE_BYTES: usize = 96 * 1024;
const MAX_FOLDERS: usize = 24;
const MAX_GIFS: usize = 128;
const MAX_NAME: usize = 64;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Folders(pub Vec<Folder>);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Folder {
    pub name: String,
    pub urls: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    Duplicate,
    Full,
}

#[cfg(target_arch = "wasm32")]
impl Error {
    pub fn label(self) -> &'static str {
        match self {
            Self::Invalid => "Entrée du dossier GIF invalide.",
            Self::Duplicate => "Un dossier GIF porte déjà ce nom.",
            Self::Full => "La limite des dossiers GIF de ce compte est atteinte.",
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
