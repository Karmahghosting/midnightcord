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
type Section = SunbirdGifPreview | { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: {
        favoriteGifSearchEnabled: Switch;
        favoriteGifSearchOption: Select;
        favoriteGifSearchPreviewResults?: Switch;
        favoriteGifSearchOpen: SettingsButton;
    }): {
        readonly favoriteGifSearchEnabled: boolean;
        readonly favoriteGifSearchOption: unknown;
        readonly favoriteGifSearchPreviewResults?: boolean;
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

export function registerFavoriteGifSearch(host: Host, defaults: { enabled?: boolean; searchOption?: SearchOption; } = {}) {
    const { commands, ui } = host;
    const nativeReader = sunbirdNativeGifReader(host.discord);
    const accountLocation = sunbirdAccountLocation(host);
    const registerCommand = typeof commands?.register === "function" ? commands.register.bind(commands) : undefined;
    const hasSearchInput = ui.supportsRevocablePageInput === true;
    const hasPreviews = ui.supportsPageImages === true && ui.supportsRevocablePageOnClose === true;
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
    let generation = 0;
    const settings = host.settings.define({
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
        if (!active || settings.favoriteGifSearchEnabled !== true) return;
        try {
            const id = accountLocation.currentPlace?.().currentUserId;
            if (isSnowflake(id) && (expectedAccount === undefined || expectedAccount === id)) return id;
        } catch { }
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function browse() {
        if (!active) return;
        if (settings.favoriteGifSearchEnabled !== true) return notice("Active la recherche de GIF favoris dans les réglages Midnightcord.");
        const id = foreground();
        if (!id) return notice("Compte Discord actif indisponible.");
        void search(id, "", notice);
    }

    function resultPages(favorites: readonly GifInput[], filter: SearchOption, query: string, valid: () => boolean) {
        let term = query;
        let gifs = find(favorites, term, filter);
        const thumbnails = hasPreviews && settings.favoriteGifSearchPreviewResults === true;
        const perPage = thumbnails ? thumbnailPageSize : pageSize;
        // Every callback also checks that its page still owns the active view.
        type Guard = <T>(run: (value: T) => void) => (value: T) => void;
        function show(heading: string, build: (button: (label: string, run: () => void) => Button, guard: Guard) => Section[]) {
            if (!valid()) return;
            closePage();
            let panel: Page | undefined;
            const guard: Guard = run => value => {
                if (!panel || page !== panel) return;
                if (!valid()) return closePage();
                try { run(value); } catch { notice("Impossible de réaliser cette action."); }
            };
            const button = (label: string, run: () => void) => {
                const press = guard(run);
                return { label, onPress() { press(undefined); } };
            };
            try {
                let dismissed = false;
                const opened = open({ title: heading, sections: build(button, guard), onClose() {
                    dismissed = true;
                    if (page === panel) page = undefined;
                } });
                if (dismissed || !valid()) opened.revoke();
                else panel = page = opened;
            }
            catch { if (valid()) notice("Impossible d’afficher les résultats GIF."); }
        }

        function results(offset: number) {
            show("GIF favoris Discord", (button, guard) => {
                const totalPages = Math.ceil(gifs.length / perPage);
                const sections: Section[] = [
                    { type: "text", text: gifs.length
                        ? `${gifs.length} GIF · page ${offset / perPage + 1}/${totalPages} · ${modeLabels[filter]}`
                        : "Aucun GIF ne correspond à cette recherche." }
                ];
                if (hasSearchInput) sections.unshift({
                    type: "input", label: "Rechercher dans les favoris…", initial: term, maxLength: maxQuery,
                    onSubmit: guard(value => {
                        const next = searchQuery(value);
                        if (next === undefined) return notice("Saisis une recherche sur une ligne, avec 120 caractères au maximum.");
                        term = next;
                        gifs = find(favorites, term, filter);
                        results(0);
                    })
                });
                for (const gif of gifs.slice(offset, offset + perPage)) {
                    const image = thumbnails && gif.width && gif.height ? sunbirdGifPreview(gif, 144, 96) : undefined;
                    if (image) sections.push(image);
                    sections.push({ type: "buttons", buttons: [button(rowLabel(gif), () => preview(gif, offset))] });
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

    async function search(id: string, query: string, report: (text: string) => void) {
        if (foreground() !== id || reading) return;
        invalidate();
        const ticket = reading = {};
        const revision = generation;
        const filter = mode(settings.favoriteGifSearchOption);
        const valid = () => revision === generation && foreground() === id && mode(settings.favoriteGifSearchOption) === filter;
        try {
            const rows = await readSunbirdNativeGifRows(reader, id, valid, maxSunbirdNativeFavoriteRows);
            if (!valid()) return;
            if (rows) resultPages(rows.gifs, filter, query, valid);
            else report("Impossible de vérifier les GIF favoris de ce compte.");
        } catch {
            if (valid()) report("Impossible de lire les GIF favoris Discord.");
        } finally {
            if (reading === ticket) reading = undefined;
        }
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
    host.onUnload(() => { active = false; invalidate(); removeCommand?.(); });

    return {
        title: "FavoriteGifSearch",
        description: "Cherche par URL, chemin ou hôte parmi les favoris Discord disponibles.",
        get buttons(): Button[] {
            if (!active || settings.favoriteGifSearchEnabled !== true) return [];
            return [{ label: browseLabel, onPress: browse }];
        }
    };
}
