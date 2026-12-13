/* Midnightcord port of Vencord CopyStickerLinks by Ven and Byeoon. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

use super::message_menu_scope::Selection;

pub(crate) const MAX_STICKERS: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Format { Png, Apng, Lottie, Gif }

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Sticker {
    id: u64,
    format: Format,
    name: String,
}

impl Sticker {
    pub(crate) fn new(id: u64, format: u64, name: &str) -> Option<Self> {
        if id < 10_000_000_000_000_000 { return None; }
        let format = match format {
            1 => Format::Png,
            2 => Format::Apng,
            3 => Format::Lottie,
            4 => Format::Gif,
            _ => return None,
        };
        let name: String = name.chars().filter(|ch| !ch.is_control() && !matches!(*ch,
            '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
        )).take(48).collect();
        Some(Self { id, format, name: name.trim().to_owned() })
    }

    pub(crate) fn label(&self) -> String {
        let name = if self.name.is_empty() { "Sticker" } else { &self.name };
        format!("{name} · {}", self.id)
    }

    pub(crate) fn url(&self) -> String {
        let id = self.id;
        match self.format {
            Format::Png | Format::Apng => format!("https://cdn.discordapp.com/stickers/{id}.png"),
            Format::Lottie => format!("https://cdn.discordapp.com/stickers/{id}.json"),
            Format::Gif => format!("https://media.discordapp.net/stickers/{id}.gif"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Offer {
    pub(crate) scope: Selection,
    pub(crate) stickers: Vec<Sticker>,
}

impl Offer {
    pub(crate) fn new(scope: Selection, primary: Option<Vec<Sticker>>, legacy: Option<Vec<Sticker>>) -> Option<Self> {
        let stickers = primary.as_ref().or(legacy.as_ref())?;
        if stickers.is_empty() || stickers.len() > MAX_STICKERS
            || stickers.iter().enumerate().any(|(index, sticker)| stickers[..index].iter().any(|prior| prior.id == sticker.id))
        {
            return None;
        }
        if let (Some(primary), Some(legacy)) = (&primary, &legacy) && !legacy.is_empty() {
            if primary.len() != legacy.len() || !primary.iter().all(|sticker|
                legacy.iter().any(|other| other.id == sticker.id && other.format == sticker.format)) { return None; }
        }
        Some(Self { scope, stickers: primary.or(legacy)? })
    }

    pub(crate) fn confirm(&self, current: Option<&Self>, choice: usize) -> Option<&Sticker> {
        (current == Some(self)).then(|| self.stickers.get(choice)).flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: u64 = 123456789012345679;
    fn scope(channel: u64) -> Selection {
        Selection::new(Some(1), Some(channel), None, Some(channel), Some(20), Some(5)).unwrap()
    }

    #[test]
    fn uses_exact_discord_cdn_for_each_sticker_format() {
        for (format, url) in [
            (1, "https://cdn.discordapp.com/stickers/123456789012345679.png"),
            (2, "https://cdn.discordapp.com/stickers/123456789012345679.png"),
            (3, "https://cdn.discordapp.com/stickers/123456789012345679.json"),
            (4, "https://media.discordapp.net/stickers/123456789012345679.gif"),
        ] {
            let sticker = Sticker::new(ID, format, " \u{202e}Salut\n ").unwrap();
            assert_eq!(sticker.url(), url);
            assert_eq!(sticker.label(), "Salut · 123456789012345679");
        }
        assert!(Sticker::new(ID, 5, "Autre").is_none());
        assert!(Sticker::new(0, 1, "Absent").is_none());
    }

    #[test]
    fn revalidates_the_entire_choice_after_a_native_dialog() {
        let png = Sticker::new(ID, 1, "Un").unwrap();
        let gif = Sticker::new(ID + 1, 4, "Deux").unwrap();
        let first = vec![png.clone(), gif.clone()];
        let mut reordered = first.clone();
        reordered.reverse();
        let shown = Offer::new(scope(2), Some(first.clone()), Some(reordered.clone())).unwrap();
        assert_eq!(shown.confirm(Some(&shown), 1), Some(&gif));
        assert_eq!(shown.confirm(Some(&shown), 2), None);
        assert!(shown.confirm(Offer::new(scope(3), Some(first), None).as_ref(), 0).is_none());
        assert!(shown.confirm(Offer::new(scope(2), Some(reordered), None).as_ref(), 0).is_none());
        assert!(Offer::new(scope(2), Some(vec![png.clone(), png.clone()]), None).is_none());
        assert!(Offer::new(scope(2), Some(vec![png]), Some(vec![gif])).is_none());
    }
}
