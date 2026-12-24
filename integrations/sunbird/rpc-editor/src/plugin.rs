/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use editor::{Images, Rule, Rules, TAG, running};
use exports::sunbird::plugin::gateway_send_handler::Verdict;
use sunbird::plugin::{
    gateway_send::{SendHook, intercept},
    settings::{Choice, Kind, Select, Spec, SwitchSpec, Value, define, get},
    ui::{copy, toast},
};
use sunbird_sdk::SendOp;

const COUNT: &str = "applicationCount";
const MAX_APPLICATIONS: usize = 8;
const ENABLED: &str = "enabled";
const APP: &str = "appId";
const CATEGORY: &str = "newActivityType";
const STREAM: &str = "newStreamUrl";
const NAME: &str = "newName";
const DETAILS: &str = "newDetails";
const STATE: &str = "newState";
const LARGE_IMAGE: &str = "newLargeImageUrl";
const SMALL_IMAGE: &str = "newSmallImageUrl";
const LARGE: &str = "newLargeImageText";
const SMALL: &str = "newSmallImageText";
const ASSETS: &str = "disableAssets";
const TIMES: &str = "disableTimestamps";
const APPLY: &str = "applyForSession";
const DETECT: &str = "showDetectedApplications";
const DETECTED: &str = "copyDetectedApplication";

thread_local! {
    static HOOK: RefCell<Option<SendHook>> = const { RefCell::new(None) };
    static ACTIVE: RefCell<Option<Rules>> = const { RefCell::new(None) };
    static SEEN: RefCell<Vec<(String, String)>> = const { RefCell::new(Vec::new()) };
    static SHOWN: RefCell<Vec<(String, String)>> = const { RefCell::new(Vec::new()) };
}

fn observe() -> Result<(), &'static str> {
    if HOOK.with_borrow(Option::is_some) { return Ok(()); }
    let hook = intercept(TAG, SendOp::PresenceUpdate.op()).map_err(|_| "Édition des activités indisponible sur ce client.")?;
    HOOK.set(Some(hook));
    Ok(())
}

fn count() -> usize {
    match get(COUNT) {
        Value::Text(value) => value.parse::<usize>().unwrap_or(1).clamp(1, MAX_APPLICATIONS),
        _ => 1,
    }
}

// Preserve the original single-rule settings and use stable keys for extra slots.
fn slot(index: usize, key: &str) -> String {
    if index == 1 { key.to_owned() } else { format!("app{index}_{key}") }
}

fn settings(active: bool, total: usize) {
    let mut specs = vec![Spec {
        key: COUNT.to_owned(), title: "Nombre d’applications".to_owned(),
        description: Some("Seules les règles affichées et activées s’appliquent aux prochaines présences de tous les comptes du client.".to_owned()),
        kind: Kind::Select(Select {
            options: (1..=MAX_APPLICATIONS).map(|i| Choice { value: i.to_string(), label: i.to_string() }).collect(),
            default: "1".to_owned(),
        }),
    }];
    for i in 1..=total {
        let line = |key: &str, title: &str, description: &str, kind: Kind| Spec {
            key: slot(i, key), title: title.to_owned(),
            description: (!description.is_empty()).then(|| description.to_owned()), kind,
        };
        let choices = [
            ("keep", "Conserver le type"), ("0", "Joue"), ("1", "Diffuse"), ("2", "Écoute"),
            ("3", "Regarde"), ("5", "Participe à une compétition"),
        ].into_iter().map(|(value, label)| Choice { value: value.to_owned(), label: label.to_owned() }).collect();
        let text = || Kind::Text(String::new());
        let switch = |default| Kind::Switch(SwitchSpec { default, holds: None });
        specs.extend([
            line(ENABLED, &format!("Activer la règle de l’application {i}"), "", switch(i == 1)),
            line(APP, "Identifiant de l’application", "", text()),
            line(CATEGORY, "Type d’activité", "Une diffusion existante conserve son type.", Kind::Select(Select { options: choices, default: "keep".to_owned() })),
            line(STREAM, "Lien de diffusion", "Pour le type Diffuse, indique un lien HTTPS Twitch ou YouTube. Laisse ce champ vide pour les autres types.", text()),
            line(NAME, "Nom", "Un champ vide conserve sa valeur. Variables du texte et des clés d’image : :name:, :details:, :state:, :large_image:, :small_image:, :large_text: et :small_text:.", text()),
            line(DETAILS, "Détails", "Écris null pour masquer cette ligne.", text()),
            line(STATE, "État de l’activité", "Écris null pour masquer cette ligne.", text()),
            line(LARGE_IMAGE, "Grande image", "Clé d’image ou adresse HTTPS publique. Écris null pour retirer l’image, sa légende et son lien.", text()),
            line(LARGE, "Légende de la grande image", "Écris null pour retirer la légende.", text()),
            line(SMALL_IMAGE, "Petite image", "Clé d’image ou adresse HTTPS publique. Écris null pour retirer l’image, sa légende et son lien.", text()),
            line(SMALL, "Légende de la petite image", "Écris null pour retirer la légende.", text()),
            line(ASSETS, "Masquer les images de l’activité", "Retire les deux images, leurs légendes et leurs liens, même personnalisés.", switch(false)),
            line(TIMES, "Masquer les horodatages de l’activité", "", switch(false)),
        ]);
    }
    specs.push(Spec {
        key: DETECT.to_owned(), title: "Afficher les applications détectées".to_owned(),
        description: Some("Liste les applications des dernières activités envoyées par ce client, hors Spotify. Lance l’application avant d’actualiser.".to_owned()),
        kind: Kind::Button(None),
    });
    SHOWN.with_borrow(|shown| for (index, (id, name)) in shown.iter().enumerate() {
        specs.push(Spec {
            key: format!("{DETECTED}{index}"), title: format!("Copier l’identifiant de {name}"),
            description: Some(id.clone()), kind: Kind::Button(None),
        });
    });
    specs.push(Spec {
        key: APPLY.to_owned(),
        title: if active { "Suspendre les règles" } else { "Appliquer pour cette session" }.to_owned(),
        description: Some("Modifier un réglage ou redémarrer le client suspend les règles. Les activités synchronisées comme Spotify restent intactes.".to_owned()),
        kind: Kind::Button(None),
    });
    define(&specs);
}

fn apply() -> Result<(), String> {
    let total = count();
    let mut rules = Vec::new();
    for i in 1..=total {
        let checked = |key| matches!(get(&slot(i, key)), Value::Switch(true));
        if !checked(ENABLED) { continue; }
        let text = |key| match get(&slot(i, key)) {
            Value::Text(value) => value,
            _ => String::new(),
        };
        let rule = Rule::new(
            &text(APP), &text(CATEGORY), [NAME, DETAILS, STATE].map(text), checked(TIMES),
            Images {
                sources: [LARGE_IMAGE, SMALL_IMAGE].map(text),
                captions: [LARGE, SMALL].map(text),
                hide: checked(ASSETS),
            },
            &text(STREAM),
        ).map_err(|reason| format!("Application {i} — {reason}"))?;
        rules.push(rule);
    }
    let rules = Rules::new(rules)?;
    observe()?;
    ACTIVE.set(Some(rules));
    settings(true, total);
    Ok(())
}

fn pause() -> bool {
    if ACTIVE.take().is_none() { return false; }
    settings(false, count());
    true
}

struct MidnightcordRPCEditor;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [gateway_send],
    description: "Personnalise le texte, le type, les images et les liens de diffusion des prochaines activités de tes applications.",
    author: "Midnightcord, port de RPCEditor par Nyako et nin0dev",
    version: "0.1.0",
)]
impl Plugin for MidnightcordRPCEditor {
    async fn init() -> Result<(), String> {
        let _ = observe();
        settings(false, 1);
        let total = count();
        if total > 1 { settings(false, total); }
        Ok(())
    }

    async fn setting_pressed(key: String) {
        if key == DETECT {
            SHOWN.set(SEEN.with_borrow(Clone::clone));
            settings(ACTIVE.with_borrow(Option::is_some), count());
            if SHOWN.with_borrow(Vec::is_empty) { toast("Aucune application détectée depuis le démarrage du module."); }
            return;
        }
        if let Some(index) = key.strip_prefix(DETECTED).and_then(|index| index.parse::<usize>().ok()) {
            if let Some((id, name)) = SHOWN.with_borrow(|shown| shown.get(index).cloned()) {
                copy(&id);
                toast(&format!("Identifiant de {name} copié."));
            }
            return;
        }
        if key != APPLY { return; }
        if pause() { return toast("Règles suspendues pour les prochaines activités."); }
        match apply() {
            Ok(()) => toast("Règles actives pour les prochaines présences sur tous les comptes."),
            Err(reason) => toast(&reason),
        }
    }

    async fn setting_changed(key: String, _value: Value) {
        // Never publish partial text while the user is editing the rules.
        if pause() { toast("Règles suspendues. Clique sur Appliquer une fois tes modifications terminées."); }
        else if key == COUNT { settings(false, count()); }
    }

    fn gateway_send(tag: u32, op: u32, data: String) -> Verdict {
        if let Some(found) = running(tag, op, &data) { SEEN.set(found); }
        ACTIVE.with_borrow(|active| {
            active.as_ref().and_then(|rules| rules.replacement(tag, op, &data))
                .map_or(Verdict::Keep, Verdict::Replace)
        })
    }
}
