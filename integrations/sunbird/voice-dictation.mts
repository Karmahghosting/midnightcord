/* Midnightcord port of VoiceDictation. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { bindNativeLibrary, type NativeLibrary, type NativeLibraryLoader } from "./native-library.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type SettingsButton = { type: "button"; title: string; onPress(): void; };
type Visual = { icon: string; label: string; tint: number | null; };
type Button = (() => void) & { update(patch: Visual): void; };
type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Destination = { accountId: string; channelId: string; guildId: string | null; };
type NativeTicket = { library: number; ticket: string; };
type PageHandle = { revoke(): void; };
type Page = { handle?: PageHandle; };
type PageSection =
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Session = {
    destination?: Destination;
    native?: NativeTicket;
    page?: Page;
    stage: "pending" | "starting" | "listening" | "finishing" | "preview";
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
    native?: NativeLibraryLoader & {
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
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: PageSection[]; onClose(): void; }): PageHandle;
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
const longStartSymbol = "midnightcord_dictation_start_v2";
const pollSymbol = "midnightcord_dictation_poll";
const finishSymbol = "midnightcord_dictation_finish";
const cancelSymbol = "midnightcord_dictation_cancel";
const maxTranscript = 1800;
const pollInterval = 200;
const shortPolls = 60;
const longPolls = 165;
const pageCheckInterval = 1_000;
const pageChecks = 10 * 60_000 / pageCheckInterval;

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

export function registerVoiceDictation(host: Host, library: NativeLibrary | null | undefined, defaults: { enabled?: boolean; language?: string; } = {}) {
    const { native, ui } = host;
    if (host.platform !== "windows"
        || typeof native?.call !== "function" || typeof ui.showSheet !== "function"
        || typeof ui.copy !== "function" || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const availableLoad = bindNativeLibrary(native, library,
        url => /^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-voice-dictation-x64\.dll(?![\s\S])/i.test(url));
    if (!availableLoad) return;
    const load = availableLoad;
    const show = ui.showSheet.bind(ui);
    const copy = ui.copy.bind(ui);
    const sleep = host.sleep.bind(host);
    const call = native.call.bind(native);
    const openPage = ui.supportsRevocablePageOnClose === true && typeof ui.openRevocablePage === "function"
        ? ui.openRevocablePage.bind(ui) : undefined;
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
        const label = stage === "listening" ? "Terminer la dictée"
            : stage === "finishing" ? "Dictée en cours de traitement"
            : stage === "starting" ? "Préparation de la dictée" : title;
        try { mounted?.update({ icon, label, tint: stage === "listening" ? 0xfff23f42 : null }); } catch { }
    }

    function cancelTicket({ library, ticket }: NativeTicket) {
        try { call(library, cancelSymbol, ticket); } catch { }
    }

    function closePage(expected: Session) {
        const page = expected.page;
        expected.page = undefined;
        try { page?.handle?.revoke(); } catch { }
    }

    function cancel() {
        const previous = session;
        session = undefined;
        if (previous) {
            if (previous.native) cancelTicket(previous.native);
            previous.native = undefined;
            closePage(previous);
        }
        updateButton();
    }

    async function watchPage(expected: Session, page: Page) {
        const current = () => session === expected && expected.page === page;
        for (let check = 0; check < pageChecks && current(); check++) {
            if (!present(expected)) break;
            // The native-ticket loop checks this same scope throughout capture and finishing.
            if (expected.stage === "listening" || expected.stage === "finishing") return;
            await sleep(pageCheckInterval);
        }
        if (current()) cancel();
    }

    function mountPage(expected: Session, pageTitle: string, sections: (here: () => boolean) => PageSection[]) {
        if (!openPage || !expected.destination || !present(expected)) return false;
        closePage(expected);
        const page: Page = {};
        expected.page = page;
        const here = () => expected.page === page && present(expected);
        const handle = openPage({
            title: pageTitle, sections: sections(here),
            onClose() { if (expected.page === page && session === expected) cancel(); }
        });
        if (typeof handle?.revoke !== "function") throw new Error("Page de dictée non révocable.");
        if (!here()) { handle.revoke(); return false; }
        page.handle = handle;
        void watchPage(expected, page).catch(() => { if (expected.page === page && session === expected) cancel(); });
        return true;
    }

    function openLibrary() {
        loaded ??= load().then(id => {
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
        const previewTitle = "Texte de la dictée";
        const insertText = async () => {
            if (!insert || !target || !present(expected)) return;
            const inserted = await insert({ accountId: target.accountId, channelId: target.channelId, text: text + " " });
            if (!inserted && present(expected)) notice("Le texte n’a pas pu être inséré dans ce brouillon.");
        };
        if (expected.page) {
            let inserting = false;
            return mountPage(expected, previewTitle, here => [
                { type: "text", text },
                { type: "buttons", buttons: [
                    ...(canInsert ? [{ label: "Insérer dans le brouillon", onPress() {
                        if (!here() || inserting) return;
                        inserting = true;
                        void insertText().catch(() => {
                            if (here()) notice("Le texte n’a pas pu être inséré dans ce brouillon.");
                        }).finally(() => { if (session === expected) cancel(); });
                    } }] : []),
                    { label: "Copier", onPress() {
                        if (!here() || inserting) return;
                        try { copy(text); }
                        catch { notice("Impossible de copier le texte de la dictée."); }
                        finally { if (session === expected) cancel(); }
                    } },
                    { label: "Fermer", onPress() { if (here()) cancel(); } }
                ] }
            ]);
        }
        const options = canInsert ? ["Insérer dans le brouillon", "Copier", "Fermer"] : ["Copier", "Fermer"];
        const choice = await show({ title: previewTitle, text, options });
        if (!present(expected)) return false;
        if (choice === (canInsert ? 1 : 0)) copy(text);
        else if (choice === 0) await insertText();
        return false;
    }

    async function capture(expected: Session, extended: boolean) {
        if (!present(expected) || expected.stage !== "pending" || ((expected.page || extended) && !expected.page?.handle)) return;
        expected.stage = "starting";
        updateButton();
        let previewMounted = false;
        try {
            const libraryId = await openLibrary();
            if (!present(expected)) return;
            const ticket = call(libraryId, extended ? longStartSymbol : startSymbol, language(settings.voiceDictationLanguage));
            if (!present(expected)) {
                if (isTicket(ticket)) cancelTicket({ library: libraryId, ticket });
                return;
            }
            if (!isTicket(ticket)) {
                notice(ticket === "busy" ? "La dictée précédente se termine."
                    : extended ? "La dictée de trente secondes est indisponible." : "Impossible de démarrer la dictée.");
                return;
            }
            expected.native = { library: libraryId, ticket };
            expected.stage = "listening";
            updateButton();
            const polls = extended ? longPolls : shortPolls;
            for (let poll = 0; poll < polls && present(expected); poll++) {
                const raw = call(libraryId, pollSymbol, ticket);
                if (!present(expected)) return;
                if (typeof raw === "string" && raw.startsWith("text:")) {
                    const text = spokenText(raw.slice(5));
                    if (text) previewMounted = await presentText(expected, text);
                    return;
                }
                if (raw !== "starting" && raw !== "playing" && raw !== "stopping") {
                    const message = raw === "no-recognizer" ? "La langue choisie exige un moteur de reconnaissance Windows installé."
                        : raw === "no-speech" ? "Aucune phrase n’a été reconnue." : "La dictée vocale est indisponible.";
                    notice(message);
                    return;
                }
                await sleep(pollInterval);
            }
        } catch {
            if (present(expected)) notice("La dictée vocale est indisponible.");
        } finally {
            if (session === expected && !previewMounted) cancel();
        }
    }

    async function confirmShortDictation(expected: Session) {
        try {
            const choice = await show({
                title,
                text: "Le moteur de reconnaissance Windows écoute le microphone par défaut jusqu’à dix secondes. Relis le texte transcrit avant de le copier ou de l’insérer dans Discord.",
                options: ["Dicter jusqu’à dix secondes", "Annuler"]
            });
            if (choice === 0) await capture(expected, false);
        } catch {
            if (present(expected)) notice("La dictée vocale est indisponible.");
        } finally {
            if (session === expected && expected.stage === "pending") cancel();
        }
    }

    function finish(expected: Session) {
        if (!present(expected) || expected.stage !== "listening" || !expected.native) return;
        const { library, ticket } = expected.native;
        let status: string | undefined;
        try {
            status = call(library, finishSymbol, ticket);
        } catch { }
        if (!present(expected)) return;
        if (status !== "finishing") return cancel();
        expected.stage = "finishing";
        updateButton();
    }

    function toggle() {
        if (!active || settings.voiceDictationEnabled !== true) return;
        if (session) {
            if (!present(session)) return cancel();
            return finish(session);
        }
        const expected: Session = { destination: destination(), stage: "pending" };
        session = expected;
        if (!openPage || !expected.destination) {
            void confirmShortDictation(expected);
            return;
        }
        try {
            const opened = mountPage(expected, title, here => [
                {
                    type: "text",
                    text: "Choisis une durée pour activer le microphone par défaut et dicter avec la reconnaissance Windows. Termine la dictée pour relire le texte avant de le copier ou de l’insérer dans ton brouillon."
                },
                { type: "buttons", buttons: [
                    { label: "Dicter jusqu’à dix secondes", onPress() { if (here()) void capture(expected, false); } },
                    { label: "Dicter jusqu’à trente secondes", onPress() { if (here()) void capture(expected, true); } },
                    { label: "Terminer et relire", onPress() { if (here()) finish(expected); } },
                    { label: "Annuler", onPress() { if (here()) cancel(); } }
                ] }
            ]);
            if (!opened && session === expected) cancel();
        } catch {
            if (present(expected)) notice("Impossible d’afficher les commandes de dictée.");
            if (session === expected) cancel();
        }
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
