/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use sunbird::plugin::{
    tweaks::{Held, take},
    ui::toast,
};

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "sidebar", title = "Barre latérale des dossiers", default = true)]
    sidebar: bool,
    #[setting(
        key = "sidebarAnim", title = "Animer la barre des dossiers",
        description = "Ouvre et referme progressivement la colonne en 200 ms avec une version compatible de Sunbird.",
        default = true
    )]
    sidebar_anim: bool,
    #[setting(
        key = "closeAllFolders",
        title = "Fermer les dossiers en quittant leurs serveurs",
        description = "Ferme les dossiers en sélectionnant un serveur hors dossier, Accueil ou un message privé.",
        default = false
    )]
    close_all_folders: bool,
    #[setting(key = "closeAllHomeButton", title = "Fermer tous les dossiers en cliquant sur Accueil", default = false)]
    close_all_home_button: bool,
    #[setting(key = "closeOthers", title = "Fermer les autres dossiers à l’ouverture d’un dossier", default = false)]
    close_others: bool,
    #[setting(key = "closeServerFolder", title = "Fermer le dossier quand je choisis un de ses serveurs", default = false)]
    close_server_folder: bool,
    #[setting(key = "forceOpen", title = "Ouvrir le dossier du serveur sélectionné", default = false)]
    force_open: bool,
}

impl Options {
    fn tweaks(self) -> [(OptionsKey, FolderTweak, bool); FolderTweak::COUNT] {
        [
            (OptionsKey::Sidebar, FolderTweak::Sidebar, self.sidebar),
            (OptionsKey::SidebarAnim, FolderTweak::SidebarAnimation, self.sidebar && self.sidebar_anim),
            (OptionsKey::CloseAllFolders, FolderTweak::CloseOutside, self.close_all_folders),
            (OptionsKey::CloseAllHomeButton, FolderTweak::CloseHome, self.close_all_home_button),
            (OptionsKey::CloseOthers, FolderTweak::CloseOthers, self.close_others),
            (OptionsKey::CloseServerFolder, FolderTweak::CloseSelected, self.close_server_folder),
            (OptionsKey::ForceOpen, FolderTweak::ForceOpen, self.force_open),
        ]
    }
}

thread_local! {
    static HELD: RefCell<[Option<Held>; FolderTweak::COUNT]> = const { RefCell::new([const { None }; FolderTweak::COUNT]) };
}

fn refresh(options: Options, changed: Option<OptionsKey>) -> Result<(), String> {
    HELD.with_borrow_mut(|held| {
        let mut unavailable = Vec::new();
        for (key, tweak, enabled) in options.tweaks() {
            if changed.is_some_and(|changed| changed != key
                && !(changed == OptionsKey::Sidebar && key == OptionsKey::SidebarAnim))
            {
                continue;
            }
            if let Err(error) = tweak.apply(held, enabled, take) {
                // Sunbird builds predating this optional capability still
                // display the original column without an animation.
                if key == OptionsKey::SidebarAnim && changed != Some(OptionsKey::SidebarAnim) { continue; }
                unavailable.push(format!("{} ({})", tweak.name(), error.name()));
            }
        }
        if unavailable.is_empty() {
            Ok(())
        } else {
            let message = format!("Réglages BetterFolders indisponibles sur cette version de Sunbird · {}", unavailable.join(", "));
            Err(message)
        }
    })
}

struct MidnightcordBetterFolders;

#[sunbird_sdk::plugin(
    platform: "desktop",
    settings: Options,
    grants: [],
    enabled: false,
    min_sunbird: "2026.12.13.2208",
    description: "Affiche les dossiers ouverts dans une barre latérale et règle leur ouverture ou leur fermeture pendant la navigation.",
    author: "Midnightcord, port de BetterFolders par juby, AutumnVN et Nuckyz",
    version: "0.1.0",
)]
impl Plugin for MidnightcordBetterFolders {
    async fn init() -> Result<(), String> {
        if let Err(message) = refresh(Options::load(), None) {
            if !HELD.with_borrow(|held| held.iter().any(Option::is_some)) {
                return Err(message);
            }
            toast(&message);
        }
        Ok(())
    }

    async fn setting_changed(key: OptionsKey, options: Options) {
        if let Err(message) = refresh(options, Some(key)) {
            toast(&message);
        }
    }
}
