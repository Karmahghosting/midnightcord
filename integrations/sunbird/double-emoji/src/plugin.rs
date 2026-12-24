/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::{Cell, RefCell};

use exports::sunbird::plugin::ui_handler::Event;
use palette::{Palette, Press, STRIDE, Target};
use sunbird::plugin::{
    host::{current_user, foreground_user},
    types::{Icon, Place},
    ui::{
        Button, ButtonStyle, Component, Dialog, DialogSize, Mounted, Node, Scroll, UiError,
        current_place, insert_composer, mount, open_dialog, toast,
    },
};
use sunbird_sdk::Slot;

const COMPOSER: u32 = 1;
const ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="10" cy="14" r="8"/><path d="M7 16q3 4 6 0M7 12v.5M13 12v.5M12 2a9 9 0 0 1 10 10"/></svg>"#;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(
        key = "palette", title = "Émojis de la palette", multiline, default = "",
        description = "Jusqu’à 36 émojis Unicode ou codes Discord <:nom:id> et <a:nom:id>, séparés par des espaces. Vide pour la palette par défaut."
    )]
    palette: String,
}

struct Opened {
    palette: Palette,
    buttons: Vec<Node>,
    _mounted: Mounted,
}

thread_local! {
    static CONTROL: RefCell<Option<Mounted>> = const { RefCell::new(None) };
    static OPENED: RefCell<Option<Opened>> = const { RefCell::new(None) };
    static GENERATION: Cell<u32> = const { Cell::new(0) };
}

fn target(place: Place) -> Option<Target> {
    Target::checked(foreground_user(), current_user(), place.channel, place.guild)
}

fn button(palette: &Palette, index: usize) -> Component {
    let selected = palette.selected(index);
    Component::Button(Button {
        label: palette.label(index), icon: None,
        style: if selected { ButtonStyle::Primary } else { ButtonStyle::Secondary },
        active: selected, disabled: false,
    })
}

fn show(palette: Palette) -> Result<Opened, UiError> {
    let columns = if palette.items.iter().any(|entry| entry.starts_with('<')) { 2 } else { 6 };
    let grid = Node::create(palette.root, &Component::Scroll(Scroll { max_height: Some(296), columns }))?;
    let mut buttons = Vec::with_capacity(palette.items.len());
    for index in 0..palette.items.len() {
        let node = Node::create(palette.root + 1 + index as u32, &button(&palette, index))?;
        grid.insert(&node, None);
        buttons.push(node);
    }
    let mounted = open_dialog(&Dialog {
        title: "Palette d’émojis".to_owned(),
        subtitle: Some("Clique plusieurs fois pour ajouter des émojis au brouillon. Les émojis utilisés restent en surbrillance.".to_owned()),
        size: DialogSize::Medium,
    }, &grid, None)?;
    Ok(Opened { palette, buttons, _mounted: mounted })
}

fn open(place: Place) {
    let Some(scope) = target(place).filter(|target_at_press| target(current_place()) == Some(*target_at_press)) else {
        return toast("Ouvre un salon pour utiliser la palette.");
    };
    let Some(root) = GENERATION.get().checked_add(STRIDE).filter(|&root| root <= u32::MAX - STRIDE) else { return };
    GENERATION.set(root);
    OPENED.take();
    let palette = match Palette::new(root, scope, &Options::load().palette) {
        Ok(palette) => palette,
        Err(reason) => return toast(reason),
    };
    match show(palette) {
        Ok(opened) if target(current_place()) == Some(scope) => OPENED.set(Some(opened)),
        Ok(_) => {}
        Err(_) => toast("Impossible d’ouvrir la palette d’émojis."),
    }
}

struct MidnightcordDoubleEmoji;

#[sunbird_sdk::plugin(
    platform: "desktop",
    grants: [],
    settings: Options,
    enabled: false,
    description: "Ajoute au composeur une palette d’émojis Unicode et de serveur qui reste ouverte après chaque insertion.",
    author: "Midnightcord",
    version: "0.1.0",
)]
impl Plugin for MidnightcordDoubleEmoji {
    async fn init() -> Result<(), String> {
        let button = Node::create(COMPOSER, &Component::Button(Button {
            label: "Palette d’émojis".to_owned(), icon: Some(Icon::Svg(ICON.to_owned())),
            style: ButtonStyle::Icon, active: false, disabled: false,
        })).map_err(|error| error.name().to_owned())?;
        let mounted = mount(Slot::ComposerActions.name(), &button).map_err(|error| error.name().to_owned())?;
        CONTROL.set(Some(mounted));
        Ok(())
    }

    async fn setting_changed(_key: OptionsKey, _options: Options) { OPENED.take(); }

    async fn account_switched(_user: u64) { OPENED.take(); }

    async fn ui_event(tag: u32, event: Event, place: Place) {
        if tag == COMPOSER && matches!(event, Event::Press) { return open(place); }
        OPENED.with_borrow_mut(|slot| {
            let Some(view) = slot else { return };
            if matches!(event, Event::Dismissed) && view.palette.root == tag {
                *slot = None;
                return;
            }
            if !matches!(event, Event::Press) { return; }
            match view.palette.press(tag, target(place), target(current_place()), |emoji| insert_composer(emoji).is_ok()) {
                Press::Ignore => {}
                Press::Close => *slot = None,
                Press::Failed => toast("Impossible d’insérer cet émoji dans le brouillon."),
                Press::Inserted(index) => {
                    let _ = view.buttons[index].update(&button(&view.palette, index));
                }
            }
        });
    }
}
