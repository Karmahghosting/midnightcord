/*
 * Midnightcord port of FavoriteGifSearch by Aria.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { GifInput } from "../../src/midnightcordplugins/gifTeams/types.js";
import { resolveSunbirdCommandAccount, sunbirdAccountLocation } from "./command-account.mts";
import { sunbirdGifPreview, type SunbirdGifPreview } from "./gif-folder-import.mts";
import {
    maxSunbirdNativeFavoriteRows,
    readSunbirdNativeGifRows,
    sunbirdNativeGifReader,
    type SunbirdGifReadHost
} from "./gif-teams-native-favorites.mjs";
import { isSnowflake } from "./portable-settings.mjs";

type SearchOption = "url" | "path" | "hostandpath";
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Select = { type: "select"; title: string; default: SearchOption; options: { value: SearchOption; label: string; }[]; onChange(): void; };
type SettingsButton = { type: "button"; title: string; onPress(): void; };
type Context = {
    currentUserId: string | null;
    channelId?: string | null;
    options?: Record<string, unknown>;
    reply(text: string): void;
};
type Button = { label: string; onPress(): void; };
type DisplaySection = SunbirdGifPreview | { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "field"; title: string; value?: string; onInput(text: string): void; };
type Section = DisplaySection
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type PanelContent = { title: string; sections: DisplaySection[]; };
type FloatingPanel = { update(content: PanelContent): boolean; close(): boolean; };
type DraftPlace = { accountId: string; channelId: string; };
type ComposerPlace = { currentUserId?: string | null; channelId?: string | null; };
type PickerButton = { remove?: () => void; removeNative?: () => void; };

interface Host {
    settings: { define(schema: {
        betterGifPickerEnabled?: Switch;
        betterGifPickerKeepOpen?: Switch;
        favoriteGifSearchEnabled: Switch;
        favoriteGifSearchOption: Select;
        favoriteGifSearchPreviewResults?: Switch;
        favoriteGifSearchKeepOpen?: Switch;
        favoriteGifSearchOpen: SettingsButton;
    }): {
        readonly betterGifPickerEnabled?: boolean;
        readonly betterGifPickerKeepOpen?: boolean;
        readonly favoriteGifSearchEnabled: boolean;
        readonly favoriteGifSearchOption: unknown;
        readonly favoriteGifSearchPreviewResults?: boolean;
        readonly favoriteGifSearchKeepOpen?: boolean;
    }; };
    commands?: { register(command: {
        name: string;
        description: string;
        options: { name: string; description: string; type: "text"; required: boolean; maxLength: number; }[];
        execute(text: string, context: Context): void;
    }): (() => void) | void; };
    discord?: SunbirdGifReadHost;
    ui: {
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        supportsPageImages?: true;
        currentPlace?(): { currentUserId: string | null; channelId?: string | null; };
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        showFloatingPanel?(options: PanelContent & { onClose(): void; }): FloatingPanel;
        insertComposerForForeground?(draft: DraftPlace & { text: string; }): Promise<boolean>;
        addComposerButton?(options: {
            label: string; icon: string; backpackId: string; backpackLabel: string; onPress(context?: ComposerPlace): void;
        }): () => void;
        addGifAction?(options: { label: string; onPress(): void; }): () => void;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const pageSize = 6;
const thumbnailPageSize = 4;
const maxQuery = 120;
const title = "Rechercher dans les GIF favoris";
const browseLabel = "Parcourir mes GIF favoris";
const pickerLabel = "Mes GIF favoris";
const pickerIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="4"/><path d="m12 6 1.8 3.8 4.2.6-3 3 .7 4.2-3.7-2-3.7 2 .7-4.2-3-3 4.2-.6Z"/></svg>';
const modeLabels: Record<SearchOption, string> = {
    url: "URL entière",
    path: "Chemin",
    hostandpath: "Hôte et chemin"
};
const specialHosts = new Set(["media.discordapp.net", "tenor.com"]);

function mode(value: unknown): SearchOption {
    return value === "url" || value === "path" ? value : "hostandpath";
}

function searchQuery(value: unknown) {
    if (value === undefined) return "";
    if (typeof value !== "string" || value.length > maxQuery || /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(value)) return;
    return value.trim().toLowerCase();
}

function parts(url: string) {
    // Shared favorites validation guarantees a normalized HTTPS URL with a path.
    const tail = url.slice(8);
    const slash = tail.indexOf("/");
    const host = tail.slice(0, slash);
    const path = tail.slice(slash).split("?", 1)[0];
    return { host, path, leaf: path.split("/").at(-1) ?? path };
}

function score(term: string, candidate: string) {
    let cursor = -1;
    for (let index = 0; index < term.length; index++) {
        cursor = candidate.indexOf(term[index], cursor + 1);
        if (cursor === -1) return;
    }
    // Classic scores each hit +1 and each miss before the last hit -1.
    return 2 * term.length - cursor - 1;
}

function find(gifs: readonly GifInput[], term: string, option: SearchOption) {
    if (!term) return gifs;
    const matches: { gif: GifInput; rank: number; index: number; }[] = [];
    for (const [index, gif] of gifs.entries()) {
        const { host, path, leaf } = parts(gif.url);
        const fragment = specialHosts.has(host) ? leaf : path;
        const value = option === "url" ? gif.url : option === "path" ? fragment : host + " " + fragment;
        const rank = score(term, value.replace(/(%20|[_-])/g, " ").toLowerCase());
        if (rank !== undefined) matches.push({ gif, rank, index });
    }
    return matches.sort((left, right) => right.rank - left.rank || left.index - right.index).map(({ gif }) => gif);
}

function rowLabel(gif: GifInput) {
    const { host, leaf } = parts(gif.url);
    let name = leaf;
    try { name = decodeURIComponent(name); } catch { }
    const plain = [...name.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "").replace(/[_-]/g, " ").trim()];
    const caption = plain.slice(0, 68).join("") + (plain.length > 68 ? "…" : "");
    return caption && caption !== host ? caption + " · " + host : host;
}

export function registerFavoriteGifSearch(host: Host, defaults: { enabled?: boolean; searchOption?: SearchOption; keepOpen?: boolean; } = {},
    pickerDefaults: { enabled?: boolean; keepOpen?: boolean; } = {}) {
    const { commands, ui } = host;
    const nativeReader = sunbirdNativeGifReader(host.discord);
    const accountLocation = sunbirdAccountLocation(host);
    const registerCommand = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const hasSearchInput = ui.supportsRevocablePageInput === true;
    const hasPreviews = ui.supportsPageImages === true && ui.supportsRevocablePageOnClose === true;
    const insert = ui.supportsRevocablePageOnClose === true && typeof ui.currentPlace === "function"
        && typeof host.discord?.foregroundUser === "function" && typeof host.discord.favoriteGifsForAccount === "function"
        && typeof ui.insertComposerForForeground === "function" ? ui.insertComposerForForeground.bind(ui) : undefined;
    const openFloating = insert && typeof ui.showFloatingPanel === "function" ? ui.showFloatingPanel.bind(ui) : undefined;
    const addPicker = insert && hasSearchInput && typeof ui.addComposerButton === "function" ? ui.addComposerButton.bind(ui) : undefined;
    if (!nativeReader || typeof accountLocation.currentPlace !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function" || (!hasSearchInput && !registerCommand)
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const reader = nativeReader;
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    let active = true;
    let expectedAccount: string | null | undefined;
    let page: Page | undefined;
    let reading: object | undefined;
    let writing: object | undefined;
    let generation = 0;
    let mounted: PickerButton | undefined;
    const settings = host.settings.define({
        ...(addPicker && {
            betterGifPickerEnabled: {
                type: "switch", title: "Ouvrir les GIF favoris depuis la barre de saisie", default: pickerDefaults.enabled === true,
                onChange: refreshPicker
            },
            ...(openFloating && {
                betterGifPickerKeepOpen: {
                    type: "switch", title: "Garder le sélecteur de favoris ouvert après insertion", default: pickerDefaults.keepOpen === true,
                    onChange: invalidate
                }
            })
        }),
        favoriteGifSearchEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: invalidate },
        favoriteGifSearchOption: {
            type: "select", title: "Rechercher dans", default: mode(defaults.searchOption), onChange: invalidate,
            options: [
                { value: "url", label: modeLabels.url },
                { value: "path", label: modeLabels.path },
                { value: "hostandpath", label: modeLabels.hostandpath }
            ]
        },
        ...(hasPreviews && {
            favoriteGifSearchPreviewResults: {
                type: "switch", title: "Afficher les aperçus dans les résultats GIF", default: true, onChange: invalidate
            }
        }),
        ...(openFloating && {
            favoriteGifSearchKeepOpen: {
                type: "switch", title: "Garder la liste Midnightcord ouverte après insertion", default: defaults.keepOpen === true,
                onChange: invalidate
            }
        }),
        favoriteGifSearchOpen: { type: "button", title: browseLabel, onPress: browse }
    });

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function invalidate() {
        generation++;
        reading = undefined;
        closePage();
    }

    function foreground() {
        if (!active || (settings.favoriteGifSearchEnabled !== true && settings.betterGifPickerEnabled !== true)) return;
        try {
            const id = accountLocation.currentPlace?.().currentUserId;
            if (isSnowflake(id) && (expectedAccount === undefined || expectedAccount === id)) return id;
        } catch { }
    }

    function draftPlace(accountId: string): DraftPlace | undefined {
        if (!insert || foreground() !== accountId) return;
        const place = accountLocation.currentPlace?.();
        if (place?.currentUserId === accountId && isSnowflake(place.channelId)) return { accountId, channelId: place.channelId };
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function browse() {
        if (!active) return;
        if (settings.favoriteGifSearchEnabled !== true) return notice("Active la recherche de GIF favoris dans les réglages Midnightcord.");
        const id = foreground();
        if (!id) return notice("Compte Discord actif indisponible.");
        void search(id, "", notice);
    }

    function resultPages(favorites: readonly GifInput[], filter: SearchOption, query: string, valid: () => boolean,
        keepOpen: boolean, draft?: DraftPlace, picker = false) {
        let term = query;
        let floatingQuery: string | undefined = query;
        let gifs = find(favorites, term, filter);
        let floating: { handle: FloatingPanel; panel: Page; } | undefined;
        let frame: object | undefined;
        const floatingMode = draft && keepOpen ? openFloating : undefined;
        const thumbnails = hasPreviews && settings.favoriteGifSearchPreviewResults === true;
        const perPage = thumbnails ? thumbnailPageSize : pageSize;
        const sameDraft = () => draft !== undefined && draftPlace(draft.accountId)?.channelId === draft.channelId;
        const currentView = () => valid() && (!floatingMode || sameDraft());
        type Guard = <T>(run: (value: T) => void) => (value: T) => void;
        type Action = (label: string, run: (visible: () => boolean) => void) => Button;

        async function addToDraft(gif: GifInput, visible: () => boolean) {
            if (!insert || !draft || writing || !visible() || !sameDraft()) return;
            const ticket = writing = {};
            let closedForDraft = false;
            const current = () => writing === ticket && valid() && sameDraft() && (closedForDraft ? page === undefined : visible());
            try {
                const latest = await readSunbirdNativeGifRows(reader, draft.accountId, current, maxSunbirdNativeFavoriteRows);
                if (!current()) return;
                if (!latest?.gifs.some(item => item.url === gif.url)) return notice("Ce GIF n’est plus dans tes favoris Discord.");
                if (!floatingMode) {
                    closedForDraft = true;
                    closePage();
                }
                if (!current()) return;
                const inserted = await insert({ ...draft, text: gif.url + " " });
                if (current()) notice(inserted === true ? "GIF ajouté au brouillon." : "Impossible d’ajouter ce GIF au brouillon.");
            } catch {
                if (current()) notice("Impossible d’ajouter ce GIF au brouillon.");
            } finally {
                if (writing === ticket) writing = undefined;
                if (floating && page === floating.panel && !currentView()) closePage();
            }
        }

        function show(heading: string, build: (button: Action, guard: Guard) => Section[]) {
            if (!currentView()) return;
            const revision = frame = {};
            let panel: Page | undefined;
            const visible = () => panel !== undefined && page === panel && frame === revision && currentView();
            const guard: Guard = run => value => {
                if (!panel || page !== panel || frame !== revision) return;
                if (!currentView()) return closePage();
                try { run(value); } catch { notice("Impossible de réaliser cette action."); }
            };
            const button: Action = (label, run) => {
                const press = guard(() => run(visible));
                return { label, onPress() { press(undefined); } };
            };
            try {
                if (floatingMode) {
                    if (!floating) {
                        closePage();
                        let dismissed = false;
                        const handle = floatingMode({ title: heading, sections: [], onClose() {
                            dismissed = true;
                            if (page === floating?.panel) page = undefined;
                        } });
                        if (dismissed || !currentView()) { handle.close(); return; }
                        floating = { handle, panel: { revoke() { handle.close(); } } };
                        page = floating.panel;
                    }
                    panel = floating.panel;
                    const updated = floating.handle.update({
                        title: heading, sections: build(button, guard).filter(section => section.type !== "input")
                    });
                    const stillCurrent = currentView();
                    if (page === panel && (!updated || !stillCurrent)) closePage();
                    if (!updated && stillCurrent) notice("Impossible d’ouvrir la liste flottante de GIF.");
                    return;
                }
                closePage();
                let dismissed = false;
                const opened = open({ title: heading, sections: build(button, guard), onClose() {
                    dismissed = true;
                    if (page === panel) page = undefined;
                } });
                if (dismissed || !currentView()) opened.revoke();
                else panel = page = opened;
            }
            catch {
                if (floating && page === floating.panel) closePage();
                if (valid()) notice("Impossible d’afficher les résultats GIF.");
            }
        }

        function updateQuery(value: string | undefined) {
            const next = value === undefined ? undefined : searchQuery(value);
            if (next === undefined) return notice("Saisis une recherche sur une ligne, avec 120 caractères au maximum.");
            term = next;
            floatingQuery = next;
            gifs = find(favorites, term, filter);
            results(0);
        }

        function results(offset: number) {
            show("GIF favoris Discord", (button, guard) => {
                const totalPages = Math.ceil(gifs.length / perPage);
                const sections: Section[] = [
                    { type: "text", text: gifs.length
                        ? `${gifs.length} GIF · page ${offset / perPage + 1}/${totalPages} · ${modeLabels[filter]}`
                        : "Aucun GIF ne correspond à cette recherche." }
                ];
                if (floatingMode) sections.unshift({
                    type: "field", title: "Rechercher dans les favoris…", value: floatingQuery,
                    onInput: guard(value => { floatingQuery = value.length <= maxQuery ? value : undefined; })
                }, { type: "buttons", buttons: [button("Rechercher", () => updateQuery(floatingQuery))] });
                else if (hasSearchInput) sections.unshift({
                    type: "input", label: "Rechercher dans les favoris…", initial: term, maxLength: maxQuery,
                    onSubmit: guard(updateQuery)
                });
                for (const gif of gifs.slice(offset, offset + perPage)) {
                    const image = thumbnails ? sunbirdGifPreview(gif, 144, 96) : undefined;
                    if (image) sections.push(image);
                    const actions = [button(rowLabel(gif), () => preview(gif, offset))];
                    if ((floatingMode || picker) && sameDraft()) {
                        actions.push(button("Ajouter au brouillon", visible => { void addToDraft(gif, visible); }));
                    }
                    sections.push({ type: "buttons", buttons: actions });
                }
                const navigation: Button[] = [];
                if (offset > 0) navigation.push(button("Précédente", () => results(offset - perPage)));
                if (offset + perPage < gifs.length) navigation.push(button("Suivante", () => results(offset + perPage)));
                if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
                return sections;
            });
        }

        function preview(gif: GifInput, offset: number) {
            show(rowLabel(gif), button => {
                const dimensions = gif.width && gif.height ? `\n${gif.width} × ${gif.height}` : "";
                const buttons = [button("Copier le lien", () => { copy(gif.url); notice("Lien du GIF copié."); })];
                if (sameDraft()) buttons.unshift(button("Ajouter au brouillon", visible => { void addToDraft(gif, visible); }));
                if (gif.src && typeof ui.openUrl === "function") {
                    buttons.push(button("Ouvrir l’aperçu public", () => ui.openUrl?.(gif.src)));
                }
                buttons.push(button("Retour aux résultats", () => results(offset)));
                const image = hasPreviews ? sunbirdGifPreview(gif) : undefined;
                return [
                    ...(image ? [image] : []),
                    { type: "text", text: gif.url + dimensions },
                    { type: "buttons", buttons }
                ];
            });
        }

        results(0);
    }

    async function search(id: string, query: string, report: (text: string) => void, pickerDraft?: DraftPlace) {
        if (foreground() !== id || reading) return;
        invalidate();
        const ticket = reading = {};
        const revision = generation;
        const filter = mode(settings.favoriteGifSearchOption);
        const draft = pickerDraft ?? draftPlace(id);
        const keepOpen = pickerDraft ? settings.betterGifPickerKeepOpen : settings.favoriteGifSearchKeepOpen;
        const valid = () => revision === generation && foreground() === id && mode(settings.favoriteGifSearchOption) === filter
            && (pickerDraft ? settings.betterGifPickerEnabled === true && draftPlace(id)?.channelId === pickerDraft.channelId
                : settings.favoriteGifSearchEnabled === true);
        try {
            const rows = await readSunbirdNativeGifRows(reader, id, valid, maxSunbirdNativeFavoriteRows);
            if (!valid()) return;
            if (rows) resultPages(rows.gifs, filter, query, valid, keepOpen === true, draft, !!pickerDraft);
            else report("Impossible de vérifier les GIF favoris de ce compte.");
        } catch {
            if (valid()) report("Impossible de lire les GIF favoris Discord.");
        } finally {
            if (reading === ticket) reading = undefined;
        }
    }

    function refreshPicker() {
        if (!addPicker) return;
        if (!active || settings.betterGifPickerEnabled !== true) {
            const previous = mounted;
            mounted = undefined;
            if (previous) invalidate();
            try { previous?.remove?.(); } catch { }
            try { previous?.removeNative?.(); } catch { }
            return;
        }
        if (mounted) return;
        const button: PickerButton = {};
        mounted = button;
        function pick(context: ComposerPlace = {}) {
            if (!active || mounted !== button || settings.betterGifPickerEnabled !== true || writing) return;
            const id = resolveSunbirdCommandAccount(accountLocation, context);
            const draft = id && draftPlace(id);
            if (draft) void search(draft.accountId, "", notice, draft);
        }
        try {
            button.remove = addPicker({
                label: pickerLabel, icon: pickerIcon, backpackId: "BetterGifPicker", backpackLabel: pickerLabel,
                onPress: pick
            });
        } catch { }
        // The GIF context menu gives us the picker's native entry point, not its selected tab.
        // The clicked GIF is intentionally ignored. Only the active account's favorites are shown.
        try { button.removeNative = ui.addGifAction?.({ label: pickerLabel, onPress() { pick(); } }); } catch { }
        if (!button.remove && !button.removeNative) mounted = undefined;
    }

    const removeCommand = registerCommand?.({
        name: "midnightcord-chercher-gif",
        description: "Recherche dans tes GIF favoris Discord sans modifier ta liste.",
        options: [{ name: "recherche", description: "Texte à retrouver dans le lien du GIF", type: "text", required: false, maxLength: maxQuery }],
        execute(_text, context) {
            if (!active) return;
            if (settings.favoriteGifSearchEnabled !== true) return context.reply("Active la recherche de GIF favoris dans les réglages Midnightcord.");
            const id = resolveSunbirdCommandAccount(accountLocation, context);
            if (!id || id !== foreground()) return;
            const query = searchQuery(context.options?.recherche);
            if (query === undefined) return context.reply("Saisis une recherche sur une ligne, avec 120 caractères au maximum.");
            void search(id, query, text => context.reply(text));
        }
    });
    host.onAccountSwitch(id => {
        expectedAccount = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => { active = false; invalidate(); refreshPicker(); removeCommand?.(); });
    refreshPicker();

    return {
        title: "FavoriteGifSearch",
        picker: addPicker && {
            title: "BetterGifPicker", description: "Accède aux favoris depuis le menu d’un GIF, la barre de saisie ou Backpack.",
            refresh: refreshPicker
        },
        description: "Cherche par URL, chemin ou hôte parmi les favoris Discord disponibles.",
        get buttons(): Button[] {
            if (!active || settings.favoriteGifSearchEnabled !== true) return [];
            return [{ label: browseLabel, onPress: browse }];
        }
    };
}
