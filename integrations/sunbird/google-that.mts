/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Select = { type: "select"; title: string; default: string; options: { value: string; label: string; }[]; onChange(): void; };
type Text = { type: "text"; title: string; default: string; maxLength: number; onChange(): void; };
type Button = { label: string; onPress(): void; };
type Section =
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "code"; text: string; monospace: boolean; }
    | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type Preparation = { query: string; link: string; } | { error: string; };
type DraftPlace = { accountId: string; channelId: string; };

interface CommandContext {
    currentUserId?: string | null;
    channelId?: string | null;
    options?: Record<string, unknown>;
    reply(text: string): string;
}

interface Host {
    settings: {
        define(schema: {
            googleThatEnabled: Switch;
            googleThatEngine: Select;
            googleThatFormat: Select;
            googleThatCustomEngineUrl: Text;
            googleThatOpen?: { type: "button"; title: string; onPress(): void; };
        }): {
            readonly googleThatEnabled: boolean;
            readonly googleThatEngine: string;
            readonly googleThatFormat: string;
            readonly googleThatCustomEngineUrl: string;
        };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: { name: string; type: "text"; description: string; required: boolean; maxLength: number; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): (() => void) | void;
    };
    ui?: {
        showSheet?(options: { title: string; text: string; monospace: boolean; options: string[]; }): Promise<number>;
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        insertComposerForForeground?(options: DraftPlace & { text: string; }): Promise<boolean>;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxQuery = 256;
const maxPreview = 2_000;
const maxEngineUrl = 512;
const openLabel = "Préparer un lien de recherche";
const previewTitle = "Lien de recherche";
const copyLabel = "Copier le lien";
const insertLabel = "Insérer dans le brouillon";
const copied = "Lien de recherche copié.";
const unavailable = "Impossible de préparer le lien de recherche.";
const searchEngines = {
    Google: "https://www.google.com/search?q=",
    Bing: "https://www.bing.com/search?q=",
    Yahoo: "https://search.yahoo.com/search?p=",
    DuckDuckGo: "https://duckduckgo.com/?q=",
    Baidu: "https://www.baidu.com/s?wd=",
    Yandex: "https://yandex.com/search/?text=",
    Ecosia: "https://www.ecosia.org/search?q=",
    Ask: "https://www.ask.com/web?q=",
    AOL: "https://search.aol.com/aol/search?q=",
    LetMeGoogleThatForYou: "https://letmegooglethat.com/?q="
};
const domainLabel = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const host = `(?:${domainLabel}(?:\\.${domainLabel})*|\\[[A-Fa-f0-9:.]+\\])`;
const searchPrefix = new RegExp(
    `^https?://${host}(?::([0-9]{1,5}))?[/?][A-Za-z0-9%._~!$&'*+,;=:@/?-]*$(?![\\s\\S])`, "i"
);

function isValidEngineUrl(value: string) {
    if (value === "") return true;
    if (typeof value !== "string" || value.length > maxEngineUrl || /%(?![\da-f]{2})/i.test(value)) return false;
    const match = searchPrefix.exec(value);
    if (!match) return false;
    const port = match[1] === undefined ? 443 : Number(match[1]);
    return port > 0 && port <= 65_535;
}

function searchLink(query: string, base: string, format: string) {
    const encoded = encodeURIComponent(query).replace(/[!'()*]/g, character => "%" + character.charCodeAt(0).toString(16).toUpperCase());
    const url = base + encoded;
    if (format === "url") return url;
    if (format === "no-embed") return "<" + url + ">";
    const label = query.replace(/[\\`*_~|\[\]<>]/g, "\\$&");
    if (format === "hyperlink") return "[" + label + "](" + url + ")";
    if (format === "hyperlink-no-embed") return "[" + label + "](<" + url + ">)";
    return url;
}

function prepare(raw: unknown, engine: string, format: string, customEngine: string): Preparation {
    if (typeof raw !== "string" || !raw.trim() || raw.length > maxQuery || /[\u0000-\u001f\u007f]/.test(raw)) {
        return { error: "Entre un texte de recherche sur une ligne, avec 256 caractères au maximum." };
    }
    if (!isValidEngineUrl(customEngine)) {
        return { error: "Vérifie l’adresse du moteur personnalisé dans les réglages GoogleThat." };
    }
    const query = raw.trim();
    try {
        const preset = Object.hasOwn(searchEngines, engine) ? searchEngines[engine as keyof typeof searchEngines] : searchEngines.Google;
        const link = searchLink(query, customEngine || preset, format);
        if (link.length <= maxPreview) return { query, link };
        return { error: "Le lien de recherche est trop long." };
    } catch { return { error: "Le texte de recherche est invalide." }; }
}

export function registerGoogleThat(host: Host, preferences: { enabled?: boolean; defaultEngine?: string; } = {}) {
    const { commands, ui } = host;
    if (typeof ui?.copy !== "function") return;
    const register = typeof ui.showSheet === "function" && typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const showSheet = ui.showSheet?.bind(ui);
    const open = ui.supportsRevocablePageInput === true && ui.supportsRevocablePageOnClose === true
        && typeof ui.currentPlace === "function" && typeof ui.openRevocablePage === "function"
        && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function" ? ui.openRevocablePage.bind(ui) : undefined;
    if (!register && !open) return;
    const copy = ui.copy.bind(ui);
    const insert = open && typeof ui.insertComposerForForeground === "function" ? ui.insertComposerForForeground.bind(ui) : undefined;
    const place = { currentPlace: ui.currentPlace?.bind(ui) };
    const toast = ui.toast?.bind(ui);
    let active = true;
    let generation = 0;
    let expectedAccount: string | undefined;
    let view: { page?: Page; } | undefined;

    function closeView() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function invalidate() {
        generation++;
        closeView();
    }

    const settings = host.settings.define({
        googleThatEnabled: {
            type: "switch", title: open ? "Activer GoogleThat" : "Activer la commande de recherche GoogleThat",
            default: preferences.enabled === true, onChange: invalidate
        },
        googleThatEngine: {
            type: "select", title: "Moteur de recherche",
            default: preferences.defaultEngine && Object.hasOwn(searchEngines, preferences.defaultEngine) ? preferences.defaultEngine : "Google",
            options: Object.keys(searchEngines).map(engine => ({ value: engine, label: engine })), onChange: invalidate
        },
        googleThatCustomEngineUrl: {
            type: "text", title: "Adresse du moteur personnalisé", default: "", maxLength: maxEngineUrl, onChange: invalidate
        },
        googleThatFormat: {
            type: "select", title: "Format du lien", default: "url",
            options: [
                { value: "url", label: "Lien direct" },
                { value: "no-embed", label: "Lien direct sans aperçu" },
                { value: "hyperlink", label: "Lien avec le texte de recherche" },
                { value: "hyperlink-no-embed", label: "Lien avec le texte de recherche, sans aperçu" }
            ],
            onChange: invalidate
        },
        ...(open && { googleThatOpen: { type: "button", title: openLabel, onPress: openGenerator } })
    });

    function notice(text: string) { try { toast?.(text); } catch { } }

    function enabled() { return active && settings.googleThatEnabled === true; }

    function foreground() {
        if (!enabled()) return;
        const account = resolveSunbirdCommandAccount(place, {});
        if (account && (expectedAccount === undefined || account === expectedAccount)) return account;
    }

    function draftPlace(accountId: string): DraftPlace | undefined {
        if (!insert || foreground() !== accountId) return;
        try {
            const current = place.currentPlace?.();
            if (current?.currentUserId === accountId && isSnowflake(current.channelId)) {
                return { accountId, channelId: current.channelId };
            }
        } catch { }
    }

    function showPage(account: string, title: string, content: (current: () => boolean) => Section[]) {
        closeView();
        if (!open || foreground() !== account) return;
        const entry: NonNullable<typeof view> = {};
        view = entry;

        function current() {
            if (view !== entry) return false;
            if (foreground() === account) return true;
            closeView();
            return false;
        }

        try {
            const page = open({
                title, sections: content(current),
                onClose() { if (view === entry) view = undefined; }
            });
            if (current()) entry.page = page;
            else page.revoke();
        } catch {
            if (current()) {
                closeView();
                notice(unavailable);
            }
        }
    }

    function openGenerator() {
        if (!active) return;
        if (!enabled()) return notice("Active GoogleThat dans les réglages Midnightcord.");
        const account = foreground();
        if (account) showInput(account, "", draftPlace(account));
        else notice("Compte Discord actif indisponible.");
    }

    function showInput(account: string, initial: string, draft?: DraftPlace) {
        showPage(account, openLabel, current => [{
            type: "input", label: "Texte à rechercher", initial, maxLength: maxQuery,
            onSubmit(raw) {
                if (!current()) return;
                const result = prepare(raw, settings.googleThatEngine, settings.googleThatFormat, settings.googleThatCustomEngineUrl);
                if ("error" in result) return notice(result.error);
                showPreview(account, result.query, result.link, draft);
            }
        }]);
    }

    function showPreview(account: string, query: string, link: string, draft?: DraftPlace) {
        showPage(account, previewTitle, current => [
            { type: "code", text: link, monospace: true },
            { type: "buttons", buttons: [
                { label: copyLabel, onPress() {
                    if (!current()) return;
                    try { copy(link); notice(copied); } catch { notice("Impossible de copier le lien."); }
                } },
                ...(draft && draftPlace(account)?.channelId === draft.channelId ? [{
                    label: insertLabel,
                    onPress() { if (current()) void insertLink(draft, query, link); }
                }] : []),
                { label: "Modifier la recherche", onPress() { if (current()) showInput(account, query, draft); } }
            ] }
        ]);
    }

    async function insertLink(draft: DraftPlace, query: string, link: string) {
        if (!insert || draftPlace(draft.accountId)?.channelId !== draft.channelId) return;
        const startedIn = ++generation;
        closeView();
        const current = () => generation === startedIn && !view && draftPlace(draft.accountId)?.channelId === draft.channelId;
        if (!current()) return;
        let inserted = false;
        try { inserted = await insert({ ...draft, text: link }); } catch { }
        if (!inserted && current()) {
            showPreview(draft.accountId, query, link, draft);
            notice("Impossible d’insérer le lien dans le brouillon.");
        }
    }

    const unregister = register?.({
        name: "midnightcord-googlethat",
        description: "Préparer un lien de recherche à copier",
        options: [{ name: "query", type: "text", description: "Texte à rechercher", required: true, maxLength: maxQuery }],
        async execute(_args, context) {
            if (!active) return;
            const account = place.currentPlace ? resolveSunbirdCommandAccount(place, context) : undefined;
            if (account === null || (expectedAccount !== undefined && (account ?? context.currentUserId) !== expectedAccount)) return;
            if (!enabled()) {
                context.reply("Active GoogleThat dans les réglages Midnightcord pour préparer tes recherches.");
                return;
            }
            const result = prepare(context.options?.query, settings.googleThatEngine, settings.googleThatFormat, settings.googleThatCustomEngineUrl);
            if ("error" in result) { context.reply(result.error); return; }

            const startedIn = generation;
            const current = () => enabled() && startedIn === generation
                && (account === undefined || resolveSunbirdCommandAccount(place, context) === account);
            try {
                const choice = await showSheet?.({ title: previewTitle, text: result.link, monospace: true, options: [copyLabel] });
                if (choice !== 0 || !current()) return;
                copy(result.link);
                context.reply(copied);
            } catch {
                if (current()) context.reply(unavailable);
            }
        }
    });

    host.onAccountSwitch?.(id => { expectedAccount = id; invalidate(); });
    host.onUnload?.(() => {
        active = false;
        invalidate();
        unregister?.();
    });

    return {
        title: "GoogleThat",
        description: open ? "Prépare et copie un lien pour le moteur de recherche choisi."
            : "Prépare et copie un lien de recherche avec /midnightcord-googlethat.",
        get buttons(): Button[] | undefined {
            if (open) return enabled() ? [{ label: openLabel, onPress: openGenerator }] : [];
        }
    };
}
