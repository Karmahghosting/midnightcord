/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use exports::sunbird::plugin::gateway_send_handler::Verdict;
use sunbird::plugin::{
    gateway_send::{intercept, SendHook},
    settings::{Kind, Spec, SwitchSpec, Value, define, get},
    storage,
    ui::toast,
};
use sunbird_sdk::SendOp;
use rules::{Games, Recent, Rules};

const PRESENCE: u32 = SendOp::PresenceUpdate.op();
const TAG: u32 = 1;
const REFRESH: &str = "refreshGames";
const DETECT: &str = "detectGames";
const SAVED: &str = "ignoredActivities";
const CATEGORIES: [(&str, &str); 5] = [
    ("ignorePlaying", "Masquer les jeux"),
    ("ignoreStreaming", "Masquer les diffusions"),
    ("ignoreListening", "Masquer les écoutes"),
    ("ignoreWatching", "Masquer les vidéos"),
    ("ignoreCompeting", "Masquer les compétitions"),
];

#[derive(Default)]
struct State {
    hook: Option<SendHook>,
    rules: Rules,
    detect: bool,
    recent: Recent,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::default();
}

fn checked(key: &str) -> bool { matches!(get(key), Value::Switch(true)) }

fn read_rules(ignored: Games) -> Result<Rules, String> {
    let text = |key| match get(key) {
        Value::Text(value) => value,
        _ => String::new(),
    };
    let [playing, streaming, listening, watching, competing] = CATEGORIES.map(|(key, _)| checked(key));
    Ok(Rules {
        hidden: [playing, streaming, listening, watching, false, competing],
        exceptions: rules::ids(&text("idsList"))?,
        names: rules::names(&text("hiddenNames"))?,
        block_list: checked("blockList"),
        ignored,
    })
}

fn saved() -> Result<Games, String> {
    Games::read(storage::get(SAVED).as_deref())
        .ok_or_else(|| "La liste locale des jeux masqués est illisible.".to_owned())
}

impl State {
    fn render(&mut self) {
        let line = |key: &str, title: &str, description: &str, kind: Kind| Spec {
            key: key.to_owned(), title: title.to_owned(),
            description: (!description.is_empty()).then(|| description.to_owned()), kind,
        };
        let switch = || Kind::Switch(SwitchSpec { default: false, holds: None });
        let mut specs = Vec::from(CATEGORIES.map(|(key, title)| line(key, title, "", switch())));
        specs.extend([
            line("blockList", "Masquer les applications listées", "Sinon, ces applications restent visibles même si leur catégorie ou leur jeu est masqué.", switch()),
            line("idsList", "Identifiants des applications", "Sépare les identifiants par des virgules ou des retours à la ligne. Liste locale commune aux comptes.", Kind::Multiline(String::new())),
            line("hiddenNames", "Masquer des activités par nom", "Un nom exact par ligne. La casse est ignorée. Les identifiants explicitement autorisés restent prioritaires. Liste locale commune aux comptes.", Kind::Multiline(String::new())),
            line(DETECT, "Repérer les jeux récents sur ce client", "Retient en mémoire les noms et identifiants des 24 derniers jeux des prochaines présences, tous comptes confondus. Désactive cette option pour vider la détection. Seuls les jeux ajoutés au filtre sont sauvegardés localement.", switch()),
        ]);
        if self.detect {
            specs.push(line(REFRESH, "Actualiser les jeux détectés", "Ajoute un jeu au filtre ou retire-le. Les autres filtres restent actifs. Les changements s’appliquent aux prochaines présences de tous les comptes.", Kind::Button(None)));
        }
        // Saved games can always be removed, even with discovery disabled.
        for (key, game) in self.recent.refresh(&self.rules.ignored) {
            let action = if self.rules.ignored.contains(game) { "Retirer du filtre" } else { "Ajouter au filtre" };
            let description = match game.id {
                Some(id) if self.rules.exceptions.contains(&id) =>
                    format!("Application {id} — sa règle explicite reste prioritaire."),
                Some(id) => format!("Application {id}"),
                None => "Jeux sans identifiant portant exactement ce nom.".to_owned(),
            };
            specs.push(line(&key, &format!("{action} · {}", game.name), &description, Kind::Button(None)));
        }
        define(&specs);
    }

    fn configure(&mut self) -> Result<(), String> {
        let detect = checked(DETECT);
        if !detect && self.detect {
            self.detect = false;
            self.recent.clear();
            self.render();
        }
        let rules = read_rules(self.rules.ignored.clone())?;
        if !rules.enabled() && !detect {
            self.hook = None;
        } else if self.hook.is_none() {
            self.hook = Some(intercept(TAG, PRESENCE).map_err(|_| "Filtre de présence indisponible.")?);
        }
        let redraw = detect != self.detect || self.rules.exceptions != rules.exceptions;
        self.rules = rules;
        self.detect = detect;
        if redraw { self.render(); }
        Ok(())
    }

    fn press(&mut self, key: &str) -> Result<(), String> {
        if self.detect != checked(DETECT) || self.rules != read_rules(saved()?)? {
            return Err("Les filtres ont changé. Vérifie les réglages avant de réessayer.".into());
        }
        if key == REFRESH && self.detect {
            self.render();
            return Ok(());
        }
        let Some(game) = self.recent.selected(key) else { return Ok(()); };
        let next = self.rules.ignored.toggle(game)?;
        storage::set(SAVED, &next.encode()).map_err(|_| "Impossible d’enregistrer ce filtre.")?;
        if saved()? != next { return Err("La sauvegarde du filtre n’a pas pu être vérifiée.".into()); }
        self.rules.ignored = next;
        self.configure()?;
        self.render();
        Ok(())
    }
}

struct MidnightcordIgnoreActivities;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [gateway_send],
    description: "Filtre tes prochaines mises à jour de présence par catégorie, jeu ou application, sur tous les comptes.",
    author: "Midnightcord, port de IgnoreActivities par Nuckyz et Kylie",
    version: "0.1.0",
)]
impl Plugin for MidnightcordIgnoreActivities {
    async fn init() -> Result<(), String> {
        STATE.with_borrow_mut(|state| {
            state.rules.ignored = saved()?;
            state.render();
            state.configure()
        })
    }

    async fn setting_changed(_key: String, _value: Value) {
        if let Err(error) = STATE.with_borrow_mut(State::configure) {
            toast(&format!("Filtre inchangé. {error}"));
        }
    }

    async fn setting_pressed(key: String) {
        if let Err(error) = STATE.with_borrow_mut(|state| state.press(&key)) { toast(&error); }
    }

    async fn account_switched(_user: u64) {
        STATE.with_borrow_mut(|state| {
            state.recent.clear();
            state.render();
        });
    }

    fn gateway_send(tag: u32, op: u32, d: String) -> Verdict {
        if tag != TAG || op != PRESENCE { return Verdict::Keep; }
        STATE.with_borrow_mut(|state| {
            state.rules.update(&d, state.detect.then_some(&mut state.recent))
                .map_or(Verdict::Keep, Verdict::Replace)
        })
    }
}
