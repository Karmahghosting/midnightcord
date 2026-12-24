/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;

use editor::{Images, Rule, TAG};
use exports::sunbird::plugin::gateway_send_handler::Verdict;
use sunbird::plugin::{
    gateway_send::{SendHook, intercept},
    settings::{Choice, Kind, Select, Spec, SwitchSpec, Value, define, get},
    ui::toast,
};
use sunbird_sdk::SendOp;

const APP: &str = "appId";
const CATEGORY: &str = "newActivityType";
const NAME: &str = "newName";
const DETAILS: &str = "newDetails";
const STATE: &str = "newState";
const LARGE: &str = "newLargeImageText";
const SMALL: &str = "newSmallImageText";
const ASSETS: &str = "disableAssets";
const TIMES: &str = "disableTimestamps";
const APPLY: &str = "applyForSession";

thread_local! {
    static ACTIVE: RefCell<Option<(SendHook, Rule)>> = const { RefCell::new(None) };
}

fn settings(active: bool) {
    let line = |key: &str, title: &str, description: &str, kind: Kind| Spec {
        key: key.to_owned(), title: title.to_owned(),
        description: (!description.is_empty()).then(|| description.to_owned()), kind,
    };
    let choices = [
        ("keep", "Conserver le type"), ("0", "Joue"), ("2", "Écoute"),
        ("3", "Regarde"), ("5", "Participe à une compétition"),
    ].into_iter().map(|(value, label)| Choice { value: value.to_owned(), label: label.to_owned() }).collect();
    define(&[
        line(APP, "Identifiant de l’application", "Les prochaines présences de cette application seront modifiées pour tous les comptes du client.", Kind::Text(String::new())),
        line(CATEGORY, "Type d’activité", "Les diffusions et les activités avec un lien conservent leur type.", Kind::Select(Select { options: choices, default: "keep".to_owned() })),
        line(NAME, "Nom", "Un champ vide conserve sa valeur. Tu peux reprendre les valeurs d’origine avec :name:, :details:, :state:, :large_text: et :small_text:.", Kind::Text(String::new())),
        line(DETAILS, "Détails", "Écris null pour masquer cette ligne.", Kind::Text(String::new())),
        line(STATE, "État de l’activité", "Écris null pour masquer cette ligne.", Kind::Text(String::new())),
        line(LARGE, "Légende de la grande image", "Uniquement si cette image existe. Écris null pour retirer la légende.", Kind::Text(String::new())),
        line(SMALL, "Légende de la petite image", "Uniquement si cette image existe. Écris null pour retirer la légende.", Kind::Text(String::new())),
        line(ASSETS, "Masquer les images de l’activité", "Retire les deux images, leurs légendes et leurs liens. Prioritaire sur les légendes personnalisées.", Kind::Switch(SwitchSpec { default: false, holds: None })),
        line(TIMES, "Masquer les horodatages de l’activité", "", Kind::Switch(SwitchSpec { default: false, holds: None })),
        line(APPLY, if active { "Suspendre la règle" } else { "Appliquer pour cette session" },
            "Modifier un réglage ou redémarrer le client suspend la règle. Les activités synchronisées comme Spotify restent intactes.", Kind::Button(None)),
    ]);
}

fn apply() -> Result<(), &'static str> {
    let text = |key: &str| match get(key) {
        Value::Text(value) => value,
        _ => String::new(),
    };
    let rule = Rule::new(
        &text(APP), &text(CATEGORY), [NAME, DETAILS, STATE].map(text),
        matches!(get(TIMES), Value::Switch(true)),
        Images { captions: [LARGE, SMALL].map(text), hide: matches!(get(ASSETS), Value::Switch(true)) },
    )?;
    let hook = intercept(TAG, SendOp::PresenceUpdate.op()).map_err(|_| "Édition des activités indisponible sur ce client.")?;
    ACTIVE.set(Some((hook, rule)));
    settings(true);
    Ok(())
}

fn pause() -> bool {
    if ACTIVE.take().is_none() { return false; }
    settings(false);
    true
}

struct MidnightcordRPCEditor;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [gateway_send],
    description: "Personnalise le texte, le type et les légendes des prochaines activités d’une application. Masque les images ou les horodatages au choix.",
    author: "Midnightcord, port de RPCEditor par Nyako et nin0dev",
    version: "0.1.0",
)]
impl Plugin for MidnightcordRPCEditor {
    async fn init() -> Result<(), String> {
        settings(false);
        Ok(())
    }

    async fn setting_pressed(key: String) {
        if key != APPLY { return; }
        if pause() { return toast("Règle suspendue pour les prochaines activités."); }
        match apply() {
            Ok(()) => toast("Règle active pour les prochaines présences de cette application sur tous les comptes."),
            Err(reason) => toast(reason),
        }
    }

    async fn setting_changed(_key: String, _value: Value) {
        // Never publish partial text while the user is editing the rule.
        if pause() { toast("Règle suspendue. Clique sur Appliquer une fois tes modifications terminées."); }
    }

    fn gateway_send(tag: u32, op: u32, data: String) -> Verdict {
        ACTIVE.with_borrow(|active| {
            active.as_ref().and_then(|(_, rule)| rule.replacement(tag, op, &data))
                .map_or(Verdict::Keep, Verdict::Replace)
        })
    }
}
