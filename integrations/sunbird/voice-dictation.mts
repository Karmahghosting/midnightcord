/* Midnightcord port of VoiceDictation. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type SettingsButton = { type: "button"; title: string; onPress(): void; };
type Visual = { icon: string; label: string; tint: number | null; };
type Button = (() => void) & { update(patch: Visual): void; };
type Library = { url: string; sha256: string; };
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Destination = { accountId: string; channelId: string; guildId: string | null; };
type Session = {
    destination?: Destination;
    native?: { library: number; ticket: string; };
    stage: "pending" | "listening" | "finishing" | "preview";
};

const languages = {
    auto: "Langue Windows par défaut",
    fr: "Français (France)",
    "en-us": "Anglais (États-Unis)",
    "en-gb": "Anglais (Royaume-Uni)",
    de: "Allemand (Allemagne)",
    es: "Espagnol (Espagne)",
    it: "Italien (Italie)",
    ja: "Japonais (Japon)",
    "zh-cn": "Chinois (Chine)",
    "zh-tw": "Chinois (Taïwan)"
} as const;
type Language = keyof typeof languages;

interface Host {
    platform?: string;
    native?: {
        load(url: string, sha256: string): Promise<number>;
        call(library: number, name: string, argument: string): string | undefined;
    };
    settings: { define(schema: {
        voiceDictationEnabled: Switch;
        voiceDictationLanguage: { type: "select"; title: string; default: Language; options: { label: string; value: Language; }[]; onChange(): void; };
        voiceDictationToggle: SettingsButton;
    }): { readonly voiceDictationEnabled: boolean; readonly voiceDictationLanguage: string; }; };
    ui: {
        currentPlace?(): Place;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        addComposerButton?(options: { icon: string; label: string; backpackId: string; backpackLabel: string; onPress(): void; }): Button;
        insertComposerForForeground?(draft: { accountId: string; channelId: string; text: string; }): Promise<boolean>;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
}

const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24"><path fill="currentColor" d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Zm-5 9H5a7 7 0 0 0 6 6.93V21H8v2h8v-2h-3v-3.07A7 7 0 0 0 19 11h-2a5 5 0 0 1-10 0Z"/></svg>';
const title = "Dictée vocale";
const startSymbol = "midnightcord_dictation_start";
const pollSymbol = "midnightcord_dictation_poll";
const finishSymbol = "midnightcord_dictation_finish";
const cancelSymbol = "midnightcord_dictation_cancel";
const maxTranscript = 1800;
const maxPolls = 60;

function language(value: unknown): Language {
    if (typeof value !== "string") return "auto";
    const item = value.trim().toLowerCase();
    const mapped = item === "en" ? "en-us" : item.replace(/^(fr-fr|de-de|es-es|it-it|ja-jp)$/, locale => locale.slice(0, 2));
    return Object.hasOwn(languages, mapped) ? mapped as Language : "auto";
}

function isTicket(value: unknown): value is string {
    return typeof value === "string" && /^[1-9][0-9]{0,19}(?![\s\S])/u.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function spokenText(value: string) {
    if (value.length > maxTranscript || /[\p{Cc}\p{Bidi_Control}]/u.test(value)) return;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
}

export function registerVoiceDictation(host: Host, library: Library | null | undefined, defaults: { enabled?: boolean; language?: string; } = {}) {
    const { native, ui } = host;
    if (host.platform !== "windows" || !library
        || !/^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-voice-dictation-x64\.dll(?![\s\S])/i.test(library.url)
        || !/^[a-f0-9]{64}(?![\s\S])/.test(library.sha256)
        || typeof native?.load !== "function" || typeof native.call !== "function" || typeof ui.showSheet !== "function"
        || typeof ui.copy !== "function" || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const config = library;
    const show = ui.showSheet.bind(ui);
    const copy = ui.copy.bind(ui);
    const sleep = host.sleep.bind(host);
    const load = native.load.bind(native);
    const call = native.call.bind(native);
    const insert = typeof ui.insertComposerForForeground === "function" ? ui.insertComposerForForeground.bind(ui) : undefined;
    let active = true;
    let loaded: Promise<number> | undefined;
    let mounted: Button | undefined;
    let session: Session | undefined;

    const settings = host.settings.define({
        voiceDictationEnabled: { type: "switch", title: "Activer la dictée vocale", default: defaults.enabled === true, onChange: refresh },
        voiceDictationLanguage: {
            type: "select", title: "Langue de reconnaissance Windows", default: language(defaults.language),
            options: (Object.keys(languages) as Language[]).map(value => ({ value, label: languages[value] })), onChange: cancel
        },
        voiceDictationToggle: { type: "button", title: "Démarrer ou terminer la dictée vocale", onPress: toggle }
    });

    function destination(): Destination | undefined {
        try {
            const place = ui.currentPlace?.();
            if (isSnowflake(place?.currentUserId) && isSnowflake(place?.channelId)
                && (place.guildId == null || isSnowflake(place.guildId))) {
                return { accountId: place.currentUserId, channelId: place.channelId, guildId: place.guildId ?? null };
            }
        } catch { }
    }

    function present(expected: Session) {
        if (!active || settings.voiceDictationEnabled !== true || session !== expected) return false;
        const given = expected.destination;
        if (!given) return true;
        const now = destination();
        return now?.accountId === given.accountId && now.channelId === given.channelId && now.guildId === given.guildId;
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function updateButton() {
        const stage = session?.stage;
        const label = stage === "listening" ? "Terminer la dictée" : stage === "finishing" ? "Dictée en cours de traitement" : title;
        try { mounted?.update({ icon, label, tint: stage === "listening" ? 0xfff23f42 : null }); } catch { }
    }

    function cancel() {
        const current = session?.native;
        session = undefined;
        if (current) {
            try { call(current.library, cancelSymbol, current.ticket); } catch { }
        }
        updateButton();
    }

    function openLibrary() {
        loaded ??= load(config.url, config.sha256).then(id => {
            if (!Number.isSafeInteger(id) || id < 0) throw new Error("Bibliothèque de dictée indisponible.");
            return id;
        }).catch(error => {
            loaded = undefined;
            throw error;
        });
        return loaded;
    }

    async function presentText(expected: Session, text: string) {
        expected.native = undefined;
        expected.stage = "preview";
        updateButton();
        const target = expected.destination;
        const canInsert = Boolean(insert && target);
        const options = canInsert ? ["Insérer dans le brouillon", "Copier", "Fermer"] : ["Copier", "Fermer"];
        const choice = await show({ title: "Texte de la dictée", text, options });
        if (!present(expected)) return;
        if (choice === (canInsert ? 1 : 0)) { copy(text); return; }
        if (choice === 0 && insert && target) {
            const inserted = await insert({ accountId: target.accountId, channelId: target.channelId, text: text + " " });
            if (!inserted && present(expected)) notice("Le texte n’a pas pu être inséré dans ce brouillon.");
        }
    }

    async function dictate(expected: Session) {
        try {
            const choice = await show({
                title,
                text: "Le moteur de reconnaissance Windows écoute le microphone par défaut jusqu’à dix secondes. Relis le texte transcrit avant de le copier ou de l’insérer dans Discord.",
                options: ["Dicter jusqu’à dix secondes", "Annuler"]
            });
            if (choice !== 0 || !present(expected)) return;
            const libraryId = await openLibrary();
            if (!present(expected)) return;
            const ticket = call(libraryId, startSymbol, language(settings.voiceDictationLanguage));
            if (!isTicket(ticket)) {
                notice(ticket === "busy" ? "La dictée précédente se termine." : "Impossible de démarrer la dictée.");
                return;
            }
            expected.native = { library: libraryId, ticket };
            expected.stage = "listening";
            updateButton();
            for (let poll = 0; poll < maxPolls && present(expected); poll++) {
                const raw = call(libraryId, pollSymbol, ticket);
                if (typeof raw === "string" && raw.startsWith("text:")) {
                    const text = spokenText(raw.slice(5));
                    if (text) await presentText(expected, text);
                    return;
                }
                if (raw !== "starting" && raw !== "playing" && raw !== "stopping") {
                    const message = raw === "no-recognizer" ? "La langue choisie exige un moteur de reconnaissance Windows installé."
                        : raw === "no-speech" ? "Aucune phrase n’a été reconnue." : "La dictée vocale est indisponible.";
                    notice(message);
                    return;
                }
                await sleep(200);
            }
        } catch {
            if (present(expected)) notice("La dictée vocale est indisponible.");
        } finally {
            if (session === expected) cancel();
        }
    }

    function toggle() {
        if (!active || settings.voiceDictationEnabled !== true) return;
        if (session) {
            if (!present(session)) return cancel();
            if (session.stage !== "listening" || !session.native) return;
            const { library, ticket } = session.native;
            try { call(library, finishSymbol, ticket); } catch { return cancel(); }
            session.stage = "finishing";
            updateButton();
            return;
        }
        const expected: Session = { destination: destination(), stage: "pending" };
        session = expected;
        void dictate(expected);
    }

    function refresh() {
        if (!active || settings.voiceDictationEnabled !== true) {
            cancel();
            const previous = mounted;
            mounted = undefined;
            try { previous?.(); } catch { }
            return;
        }
        if (mounted || typeof ui.addComposerButton !== "function") return;
        try { mounted = ui.addComposerButton({ icon, label: title, backpackId: "voice-dictation", backpackLabel: title, onPress: toggle }); } catch { }
    }

    host.onAccountSwitch(cancel);
    host.onUnload(() => { active = false; refresh(); });
    refresh();
    return { title: "VoiceDictation", description: "Dicte un texte avec la reconnaissance Windows et relis-le avant de l’insérer.", refresh };
}
