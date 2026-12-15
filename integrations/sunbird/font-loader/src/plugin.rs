/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use sunbird::plugin::{
    appearance::{Look, fonts, set_fonts},
    settings::{Choice, Kind, Select, Spec, Value, define, get},
    ui::toast,
};

use crate::families::{Families, Override};

const MAIN: &str = "fontLoaderMain";
const MONO: &str = "fontLoaderMono";
const RELOAD: &str = "refreshFontLoaderFamilies";
const DEFAULT: &str = "Discord (par défaut)";
const UNAVAILABLE: &str = "Les familles de polices installées sont indisponibles sur ce client.";
const APPLY_FAILED: &str = "Sunbird n’a pas pu appliquer les polices sélectionnées.";

thread_local! {
    static INSTALLED: RefCell<Families> = RefCell::default();
    static FONT_OVERRIDE: RefCell<Override<Look>> = const { RefCell::new(Override::new()) };
}

fn spec(key: &str, title: &str, kind: Kind) -> Spec {
    Spec { key: key.to_owned(), title: title.to_owned(), description: None, kind }
}

fn update_catalog() -> Result<(), String> {
    let installed = Families::new(fonts().map_err(|_| UNAVAILABLE.to_owned())?);
    let options = std::iter::once(Choice { value: String::new(), label: DEFAULT.to_owned() })
        .chain(installed.names().map(|name| Choice { value: name.to_owned(), label: name.to_owned() }))
        .collect::<Vec<_>>();
    define(&[
        spec(MAIN, "Police principale", Kind::Select(Select { options: options.clone(), default: String::new() })),
        spec(MONO, "Police des blocs de code", Kind::Select(Select { options, default: String::new() })),
        spec(RELOAD, "Actualiser les polices installées", Kind::Button(None)),
    ]);
    INSTALLED.set(installed);
    Ok(())
}

fn selected(key: &str) -> String {
    match get(key) {
        Value::Text(value) => value,
        _ => String::new(),
    }
}

fn apply_selection() -> Result<(), String> {
    let main = selected(MAIN);
    let mono = selected(MONO);
    let choice = INSTALLED.with_borrow(|set| set.selection(&main, &mono));
    FONT_OVERRIDE.with_borrow_mut(|current| current.apply(choice, set_fonts))
        .map_err(|_| APPLY_FAILED.to_owned())
}

struct MidnightcordFontLoader;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    enabled: false,
    description: "Utilise les polices installées pour le texte et les blocs de code de Discord.",
    author: "Midnightcord, port de FontLoader",
    version: "0.1.0",
)]
impl Plugin for MidnightcordFontLoader {
    async fn init() -> Result<(), String> {
        update_catalog()?;
        if let Err(message) = apply_selection() { toast(&message); }
        Ok(())
    }

    async fn setting_changed(key: String, _value: Value) {
        if matches!(key.as_str(), MAIN | MONO)
            && let Err(message) = apply_selection()
        {
            toast(&message);
        }
    }

    async fn setting_pressed(key: String) {
        if key == RELOAD
            && let Err(message) = update_catalog().and_then(|()| apply_selection())
        {
            toast(&message);
        }
    }
}
