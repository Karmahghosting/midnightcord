/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::collections::{BTreeMap, btree_map::Entry};

pub(crate) type MountedIcons<Lease> = BTreeMap<u64, (String, Lease)>;
pub(crate) type Icons = BTreeMap<u64, String>;
pub(crate) const MAX_ICONS: usize = 32;
pub(crate) const MAX_ICON_URL: usize = 2048;

pub(crate) fn numeric_id(value: &str) -> Option<u64> {
    if value.is_empty() || value.len() > 20 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok().filter(|id| *id != 0)
}

pub(crate) fn png_on_discord(url: &str) -> bool {
    if url.len() > MAX_ICON_URL || !url.bytes().all(|b| b.is_ascii_graphic()) || url.contains(['\\', '#', '@']) {
        return false;
    }
    let Some(suffix) = url
        .strip_prefix("https://cdn.discordapp.com/")
        .or_else(|| url.strip_prefix("https://media.discordapp.net/"))
    else {
        return false;
    };

    let (path, query) = suffix.split_once('?').unwrap_or((suffix, ""));
    if !query.is_empty() && !query.split('&').all(|field| {
        field.split_once('=').is_some_and(|(key, value)| {
            !value.is_empty() && value.len() <= 128 && value.bytes().all(|b| b.is_ascii_alphanumeric())
                && matches!(key, "size" | "width" | "height" | "format" | "quality" | "ex" | "is" | "hm")
                && (key != "format" || value == "png")
        })
    }) {
        return false;
    }

    let parts: Vec<_> = path.split('/').collect();
    match parts.as_slice() {
        ["emojis", filename] => filename.strip_suffix(".png").and_then(numeric_id).is_some(),
        ["avatars" | "icons" | "banners", owner, filename] => {
            numeric_id(owner).is_some()
                && filename.strip_suffix(".png").is_some_and(|hash| {
                    !hash.is_empty() && hash.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                })
        }
        ["attachments", channel, attachment, filename] => {
            numeric_id(channel).is_some() && numeric_id(attachment).is_some()
                && filename.ends_with(".png") && !filename.starts_with('.')
                && filename.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-%".contains(&b))
                && !filename.to_ascii_lowercase().contains("%2f")
                && !filename.to_ascii_lowercase().contains("%5c")
                && !filename.to_ascii_lowercase().contains("%2e")
                && !filename.contains("%25")
        }
        _ => false,
    }
}

pub(crate) fn parse_icons(input: &str) -> Result<Icons, Option<usize>> {
    if input.len() > 8192 {
        return Err(None);
    }
    let mut icons = BTreeMap::new();
    for (index, line) in input.lines().enumerate() {
        let mut words = line.split_ascii_whitespace();
        let Some(id) = words.next() else { continue };
        let id = numeric_id(id).ok_or(Some(index + 1))?;
        let url = words.next().filter(|url| png_on_discord(url)).ok_or(Some(index + 1))?;
        if words.next().is_some() {
            return Err(Some(index + 1));
        }
        match icons.entry(id) {
            Entry::Vacant(slot) => { slot.insert(url.to_owned()); }
            Entry::Occupied(_) => return Err(Some(index + 1)),
        }
        if icons.len() > MAX_ICONS {
            return Err(None);
        }
    }
    Ok(icons)
}

pub(crate) fn update_icons<Lease, Error>(
    current: &mut MountedIcons<Lease>,
    requested: Icons,
    mut mount: impl FnMut(u64, &str) -> Result<Lease, Error>,
    persist: impl FnOnce() -> Result<(), Error>,
) -> Result<(), Error> {
    let mut replacements = BTreeMap::new();
    for (&id, url) in &requested {
        if current.get(&id).is_none_or(|(shown, _)| shown != url) {
            replacements.insert(id, (url.clone(), mount(id, url)?));
        }
    }
    // A failed write drops only the staged leases. The previous icons still own their handles.
    persist()?;
    current.retain(|id, _| requested.contains_key(id) && !replacements.contains_key(id));
    current.append(&mut replacements);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ICON: &str = "https://cdn.discordapp.com/emojis/123.png?size=128";
    const OTHER_ICON: &str = "https://media.discordapp.net/attachments/14/16/folder.png?ex=000ff&is=00ff&hm=a9bc";

    #[test]
    fn reads_multiple_ids_exactly_and_accepts_direct_discord_images() {
        let icons = parse_icons(&format!("\n42 {ICON}\r\n18446744073709551615 {OTHER_ICON}\n")).unwrap();
        assert_eq!(icons[&42], ICON);
        assert_eq!(icons[&u64::MAX], OTHER_ICON);
        assert_eq!(parse_icons("  \n"), Ok(BTreeMap::new()));
    }

    #[test]
    fn refuses_unsupported_inputs_without_applying_a_partial_list() {
        for invalid in [
            "https://cdn.discordapp.com.attacker.test/emojis/123.png",
            "https://cdn.discordapp.com/external/old/emojis/123.png",
            "https://cdn.discordapp.com/attachments/14/16/bad%2Fname.png",
            "https://cdn.discordapp.com/emojis/123.png?format=webp",
            "https://cdn.discordapp.com/emojis/123.png?redirect=https://elsewhere.test",
            "http://cdn.discordapp.com/emojis/123.png",
        ] {
            assert_eq!(parse_icons(&format!("42 {ICON}\n43 {invalid}")), Err(Some(2)));
        }
        assert_eq!(parse_icons(&format!("42 {ICON}\n042 {OTHER_ICON}")), Err(Some(2)));
        assert_eq!(parse_icons(&format!("18446744073709551616 {ICON}")), Err(Some(1)));
        assert_eq!(parse_icons(&" ".repeat(8193)), Err(None));
    }

    #[test]
    fn keeps_unchanged_handles_and_retains_previous_icons_if_a_replacement_fails() {
        let mut current = BTreeMap::from([(1, (ICON.to_owned(), 7))]);
        let desired = BTreeMap::from([(1, ICON.to_owned()), (2, OTHER_ICON.to_owned())]);
        assert_eq!(update_icons(&mut current, desired.clone(), |_, _| Err(()), || Ok(())), Err(()));
        assert_eq!(current, BTreeMap::from([(1, (ICON.to_owned(), 7))]));
        update_icons(&mut current, desired, |id, _| {
            assert_eq!(id, 2);
            Ok::<_, ()>(9)
        }, || Ok(())).unwrap();
        assert_eq!(current[&1].1, 7);
        assert_eq!(current[&2].1, 9);
        update_icons(&mut current, BTreeMap::new(), |_, _| -> Result<i32, ()> { unreachable!() }, || Ok(())).unwrap();
        assert!(current.is_empty());
    }

    #[test]
    fn keeps_the_existing_leases_if_persistence_fails_after_mounting() {
        let mut current = BTreeMap::from([(1, (ICON.to_owned(), 7))]);
        let desired = BTreeMap::from([(2, OTHER_ICON.to_owned())]);
        assert_eq!(update_icons(&mut current, desired, |_, _| Ok(8), || Err(())), Err(()));
        assert_eq!(current, BTreeMap::from([(1, (ICON.to_owned(), 7))]));
    }
}
