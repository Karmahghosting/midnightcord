/* SPDX-License-Identifier: GPL-3.0-or-later */

use std::cell::RefCell;
use exports::sunbird::plugin::gateway_send_handler::Verdict;
use sunbird::plugin::{gateway_send::{intercept, SendHook}, ui::toast};
use sunbird_sdk::SendOp;
use rules::Rules;

const PRESENCE: u32 = SendOp::PresenceUpdate.op();
const TAG: u32 = 1;

#[derive(sunbird_sdk::Settings)]
struct Options {
    #[setting(key = "ignorePlaying", title = "Masquer les jeux", default = false)]
    playing: bool,
    #[setting(key = "ignoreStreaming", title = "Masquer les diffusions", default = false)]
    streaming: bool,
    #[setting(key = "ignoreListening", title = "Masquer les écoutes", default = false)]
    listening: bool,
    #[setting(key = "ignoreWatching", title = "Masquer les vidéos", default = false)]
    watching: bool,
    #[setting(key = "ignoreCompeting", title = "Masquer les compétitions", default = false)]
    competing: bool,
    #[setting(key = "blockList", title = "Masquer les applications listées", description = "Sinon, ces applications restent visibles même si leur catégorie est masquée.", default = false)]
    block_list: bool,
    #[setting(key = "idsList", title = "Identifiants des applications", description = "Sépare les identifiants par des virgules ou des retours à la ligne. Liste locale commune aux comptes.", multiline, default = "")]
    ids: String,
    #[setting(key = "hiddenNames", title = "Masquer des activités par nom", description = "Un nom exact par ligne, même pour les jeux sans identifiant. La casse est ignorée. Les identifiants explicitement autorisés restent prioritaires. Liste locale commune aux comptes.", multiline, default = "")]
    names: String,
}

thread_local! {
    static ACTIVE: RefCell<Option<(SendHook, Rules)>> = const { RefCell::new(None) };
}

fn configure(options: Options) -> Result<(), String> {
    let rules = Rules {
        hidden: [options.playing, options.streaming, options.listening, options.watching, false, options.competing],
        exceptions: rules::ids(&options.ids)?,
        names: rules::names(&options.names)?,
        block_list: options.block_list,
    };
    ACTIVE.with_borrow_mut(|current| {
        if !rules.enabled() {
            *current = None;
        } else if let Some((_, active)) = current {
            *active = rules;
        } else {
            let hook = intercept(TAG, PRESENCE).map_err(|_| "Filtre de présence indisponible.")?;
            *current = Some((hook, rules));
        }
        Ok(())
    })
}

struct MidnightcordIgnoreActivities;

#[sunbird_sdk::plugin(
    platform: "desktop",
    enabled: false,
    grants: [gateway_send],
    settings: Options,
    description: "Filtre tes prochaines mises à jour de présence par catégorie ou application, sur tous les comptes.",
    author: "Midnightcord, port de IgnoreActivities par Nuckyz et Kylie",
    version: "0.1.0",
)]
impl Plugin for MidnightcordIgnoreActivities {
    async fn init() -> Result<(), String> {
        configure(Options::load())
    }

    async fn setting_changed(_key: OptionsKey, options: Options) {
        if let Err(error) = configure(options) {
            toast(&format!("Filtre inchangé. {error}"));
        }
    }

    fn gateway_send(tag: u32, op: u32, d: String) -> Verdict {
        if tag != TAG || op != PRESENCE {
            return Verdict::Keep;
        }
        ACTIVE.with_borrow(|active| {
            active.as_ref().and_then(|(_, rules)| rules.filter(&d))
                .map_or(Verdict::Keep, Verdict::Replace)
        })
    }
}
