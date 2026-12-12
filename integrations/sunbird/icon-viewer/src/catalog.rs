/* SPDX-License-Identifier: GPL-3.0-or-later */

pub(crate) struct Icon {
    pub name: &'static str,
    keywords: &'static str,
}

// Names used in the public Sunbird UI declarations, runtime icon map and example plugins.
pub(crate) const ICONS: &[Icon] = &[
    Icon { name: "AngleBrackets", keywords: "code chevrons balises" },
    Icon { name: "Copy", keywords: "copier presse papier" },
    Icon { name: "EmojiGrinningFaceWithBigEyes", keywords: "emoji sourire visage" },
    Icon { name: "Gif", keywords: "image animation" },
    Icon { name: "Id", keywords: "identifiant utilisateur identité identite" },
    Icon { name: "ImageSpoiler", keywords: "image masquée masquee révéler reveler" },
    Icon { name: "Link", keywords: "lien url chaîne chaine" },
    Icon { name: "MagnifyingGlass", keywords: "recherche loupe search" },
    Icon { name: "PanelOpen", keywords: "ouvrir panneau barre latérale laterale" },
    Icon { name: "PuzzlePiecePlus", keywords: "plugin module extension piece pièce" },
    Icon { name: "ScreenArrow", keywords: "partage écran ecran diffusion stream" },
    Icon { name: "Trash", keywords: "corbeille supprimer effacer delete" },
];

const MAX_QUERY_BYTES: usize = 96;

pub(crate) fn filter(query: &str) -> Vec<usize> {
    if query.len() > MAX_QUERY_BYTES || query.chars().any(|character| character.is_control()) {
        return Vec::new();
    }
    let query = query.to_lowercase();
    ICONS.iter().enumerate().filter_map(|(index, icon)| {
        let name = icon.name.to_ascii_lowercase();
        query.split_whitespace().all(|word| name.contains(word) || icon.keywords.contains(word)).then_some(index)
    }).collect()
}

pub(crate) fn visible_name(visible: &[usize], index: usize) -> Option<&'static str> {
    if !visible.contains(&index) {
        return None;
    }
    ICONS.get(index).map(|icon| icon.name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(query: &str) -> Vec<&'static str> {
        filter(query).into_iter().map(|index| ICONS[index].name).collect()
    }

    #[test]
    fn displays_the_catalogue_in_stable_order_by_default() {
        assert_eq!(names(" "), ICONS.iter().map(|icon| icon.name).collect::<Vec<_>>());
        for pair in ICONS.windows(2) {
            assert!(pair[0].name < pair[1].name);
        }
        assert!(ICONS.iter().all(|icon| icon.name.chars().all(|letter| letter.is_ascii_alphabetic())));
    }

    #[test]
    fn matches_names_and_all_french_or_english_terms_case_insensitively() {
        assert_eq!(names("  ANGLE brackets  "), ["AngleBrackets"]);
        assert_eq!(names("ÉCRAN partage"), ["ScreenArrow"]);
        assert_eq!(names("image"), ["Gif", "ImageSpoiler"]);
        assert!(names("image destroy").is_empty());
    }

    #[test]
    fn rejects_inputs_with_control_characters_and_long_filters() {
        assert!(filter("gif\0").is_empty());
        assert!(filter(" ".repeat(MAX_QUERY_BYTES + 1).as_str()).is_empty());
        assert!(filter("<svg><script>").is_empty());
    }

    #[test]
    fn does_not_select_hidden_or_fabricated_rows() {
        let results = filter("screen");
        assert_eq!(visible_name(&results, results[0]), Some("ScreenArrow"));
        assert_eq!(visible_name(&filter("gif"), results[0]), None);
        assert_eq!(visible_name(&[usize::MAX], usize::MAX), None);
    }
}
