/* SPDX-License-Identifier: GPL-3.0-or-later */

use crate::exclusions::{ListKind, MAX_IDS, MAX_INPUT_BYTES};

use super::*;

const LISTS: [(ListKind, &str); 4] = [
    (ListKind::Authors, "Auteurs à exclure"),
    (ListKind::Channels, "Salons ou catégories à exclure"),
    (ListKind::Guilds, "Serveurs à exclure"),
    (ListKind::AllowedAuthors, "Auteurs, salons ou serveurs autorisés"),
];
const SAVE: u32 = LISTS.len() as u32 + 1;
const CANCEL: u32 = SAVE + 1;

struct Editor {
    tag: u32,
    owner: u64,
    key: String,
    previous: Option<String>,
    inputs: [Option<String>; LISTS.len()],
    _mount: Mounted,
}

thread_local! {
    static EDITOR: RefCell<Option<Editor>> = const { RefCell::new(None) };
}

pub(super) fn close_exclusions() {
    EDITOR.take();
}

fn mount_editor(tag: u32, owner: u64, inputs: &[Option<String>; LISTS.len()], recover: bool) -> Result<Mounted, UiError> {
    let root = Node::create(tag, &Component::Column(Stack { gap: Space::Sm, align: Align::Stretch, wrap: false }))?;
    let fields = Node::create(tag, &Component::Scroll(Scroll { max_height: Some(440), columns: 1 }))?;
    let explanation = format!(
        "Sépare jusqu’à {MAX_IDS} identifiants Discord par des virgules. Une liste d’autorisation vide laisse passer tous les auteurs admissibles."
    );
    fields.insert(&label(tag, explanation, TextStyle::Muted)?, None);
    if recover {
        fields.insert(&label(tag, "Les listes locales sont illisibles. Enregistrer les remplacera par les listes ci-dessous.".to_owned(),
            TextStyle::Body)?, None);
    }
    for (index, ((_, title), value)) in LISTS.iter().zip(inputs).enumerate() {
        fields.insert(&label(tag, (*title).to_owned(), TextStyle::Label)?, None);
        fields.insert(&Node::create(tag + 1 + index as u32, &Component::Input(Input {
            initial: value.clone().unwrap_or_default(),
            placeholder: "Identifiants séparés par des virgules".to_owned(),
            style: InputStyle::Plain,
            multiline: true,
        }))?, None);
    }
    root.insert(&fields, None);
    let buttons = Node::create(tag, &Component::Row(Stack { gap: Space::Sm, align: Align::Center, wrap: true }))?;
    buttons.insert(&button(tag + SAVE, "Enregistrer les listes", ButtonStyle::Primary)?, None);
    buttons.insert(&button(tag + CANCEL, "Annuler", ButtonStyle::Ghost)?, None);
    root.insert(&buttons, None);
    open_dialog(&Dialog {
        title: "Exclusions et autorisations du journal".to_owned(),
        subtitle: Some(format!("Compte Discord {owner}")), size: DialogSize::Medium,
    }, &root, None)
}

pub(super) fn open_exclusions() {
    let Some(owner) = foreground_owner() else { return toast("Connecte un compte Discord pour régler les exclusions."); };
    let Some(key) = exclusions::storage_key(owner) else { return; };
    let Some(tag) = next_tag() else { return; };
    let previous = storage::get(&key);
    let lists = exclusions::read(owner, previous.as_deref());
    let recover = lists.is_none();
    let lists = lists.unwrap_or_default();
    let inputs = LISTS.map(|(kind, _)| Some(lists.text(kind)));
    if foreground_owner() != Some(owner) { return; }
    CONSENT.set(None);
    close_view();
    close_exclusions();
    match mount_editor(tag, owner, &inputs, recover) {
        Ok(mount) if foreground_owner() == Some(owner) => {
            EDITOR.set(Some(Editor { tag, owner, key, previous, inputs, _mount: mount }));
            defer(EXCLUSIONS_WATCH, u64::from(tag));
        }
        Ok(_) => {}
        Err(_) => toast("Impossible d’afficher les exclusions du journal."),
    }
}

fn save(tag: u32) {
    let plan = EDITOR.with_borrow(|slot| {
        let Some(editor) = slot.as_ref().filter(|editor| editor.tag == tag) else { return Ok(None); };
        let mut lists = Exclusions::default();
        for ((kind, title), input) in LISTS.into_iter().zip(&editor.inputs) {
            let Some(ids) = input.as_deref().and_then(exclusions::parse) else { return Err(title); };
            if !lists.replace(kind, ids) { return Err(title); }
        }
        Ok(Some((editor.owner, editor.key.clone(), editor.previous.clone(), lists)))
    });
    let (owner, key, previous, lists) = match plan {
        Ok(Some(plan)) => plan,
        Ok(None) => return,
        Err(title) => return toast(&format!("Vérifie les identifiants du champ « {title} ».")),
    };
    if foreground_owner() != Some(owner) { return close_exclusions(); }
    if storage::get(&key) != previous {
        close_exclusions();
        return toast("Les listes ont changé. Rouvre les réglages pour les modifier.");
    }
    if previous.is_some() && exclusions::read(owner, previous.as_deref()).as_ref() == Some(&lists) {
        return close_exclusions();
    }
    let Some(encoded) = exclusions::encode(owner, &lists) else { return toast("Impossible de préparer ces listes."); };
    if foreground_owner() != Some(owner) { return close_exclusions(); }
    if storage::set(&key, &encoded).is_err() || storage::get(&key).as_deref() != Some(encoded.as_str()) {
        stop();
        return toast("Impossible d’enregistrer les listes du journal.");
    }
    close_exclusions();
    stop();
    toast("Listes enregistrées. Redémarre le suivi pour les appliquer.");
}

pub(super) fn exclusion_event(tag: u32, event: &UiEvent) -> bool {
    let selected = EDITOR.with_borrow(|slot| {
        let editor = slot.as_ref()?;
        let offset = tag.checked_sub(editor.tag).filter(|offset| *offset <= CANCEL)?;
        Some((editor.tag, editor.owner, offset))
    });
    let Some((base, owner, offset)) = selected else { return false; };
    if foreground_owner() != Some(owner) {
        close_exclusions();
        return true;
    }
    match (offset, event) {
        (0, UiEvent::Dismissed) | (CANCEL, UiEvent::Press) => close_exclusions(),
        (SAVE, UiEvent::Press) => save(base),
        (field, UiEvent::Input(value) | UiEvent::Submit(value)) if (1..SAVE).contains(&field) => {
            EDITOR.with_borrow_mut(|slot| {
                if let Some(editor) = slot.as_mut().filter(|editor| editor.tag == base) {
                    editor.inputs[field as usize - 1] = (value.len() <= MAX_INPUT_BYTES).then(|| value.clone());
                }
            });
        }
        _ => {}
    }
    true
}

pub(super) async fn watch_exclusions(tag: u32) {
    sleep(1_000).await;
    let owner = EDITOR.with_borrow(|slot| slot.as_ref().filter(|editor| editor.tag == tag).map(|editor| editor.owner));
    if let Some(owner) = owner {
        if foreground_owner() == Some(owner) { defer(EXCLUSIONS_WATCH, u64::from(tag)); } else { close_exclusions(); }
    }
}
