/* SPDX-License-Identifier: GPL-3.0-or-later */

import type { GifInput } from "../../src/midnightcordplugins/gifTeams/types.js";
import {
    maxSunbirdGifSelectionLength, maxSunbirdGifShareItems, sunbirdGifPreview, type SunbirdGifPreview
} from "./gif-folder-import.mjs";

type Button = { label: string; onPress(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; initial: string; onSubmit(text: string): void; }
    | SunbirdGifPreview;
type Page = { revoke(): void; };

interface PickerUi {
    supportsPageImages?: boolean;
    supportsRevocablePageInput?: boolean;
    supportsRevocablePageOnClose?: boolean;
    openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
}

const pageSize = 6;
const maxSearchLength = 128;
const unsafeInput = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

function searchKey(value: string) {
    return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function favoriteLabel(url: string) {
    const path = url.split("?", 1)[0].slice("https://".length);
    const host = path.split("/", 1)[0];
    const tail = path.slice(path.lastIndexOf("/") + 1);
    try {
        const label = decodeURIComponent(tail).replace(/\.(?:gif|webp|avif|png|jpe?g|mp4|webm)$/i, "")
            .replace(/[_-]+/g, " ").trim();
        if (label && !unsafeInput.test(label) && label !== host) return `${Array.from(label).slice(0, 60).join("")} · ${host}`;
    } catch { }
    return host;
}

export function confirmedNativeGifSelection(gifs: readonly GifInput[], latest: readonly GifInput[]) {
    const current = new Map(latest.map(gif => [gif.url, gif]));
    return gifs.every(gif => {
        const observed = current.get(gif.url);
        return observed?.src === gif.src && observed.width === gif.width && observed.height === gif.height && observed.format === gif.format;
    });
}

export function createNativeGifSelection(ui: PickerUi, notice: (message: string) => void) {
    if (ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.openRevocablePage !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    let cancelActive: (() => void) | undefined;

    function choose(
        favorites: readonly GifInput[],
        previouslyShared: readonly Readonly<GifInput>[],
        current: () => boolean
    ): Promise<GifInput[] | undefined> {
        cancelActive?.();
        if (!current()) return Promise.resolve(undefined);
        return new Promise(resolve => {
            const existing = new Set(previouslyShared.map(gif => gif.url));
            const entries = favorites.map((gif, index) => {
                const label = favoriteLabel(gif.url);
                return { gif, label: `${index + 1}. ${label}`, searchName: searchKey(label + " " + gif.url.split("?", 1)[0]) };
            });
            const selected = new Set(favorites.filter(({ url }) => existing.has(url)).map(({ url }) => url));
            let query = "";
            let selectedOnly = false;
            let page: Page | undefined;
            let version = 0;
            const valid = () => cancelActive === cancel && current();
            const closePage = () => {
                version++;
                const previous = page;
                page = undefined;
                try { previous?.revoke(); } catch { }
            };
            const finish = (result?: GifInput[]) => {
                if (cancelActive !== cancel) return;
                cancelActive = undefined;
                closePage();
                selected.clear();
                entries.length = 0;
                resolve(result);
            };
            const cancel = cancelActive = () => finish();

            function show(title: string, render: (button: (label: string, action: () => void) => Button, onscreen: () => boolean) => Section[]) {
                if (!valid()) return cancel();
                closePage();
                const revision = version;
                const onscreen = () => valid() && version === revision;
                const button = (label: string, action: () => void): Button => ({
                    label, onPress() { if (onscreen()) action(); }
                });
                try {
                    const shown = open({ title, sections: render(button, onscreen), onClose() { if (onscreen()) cancel(); } });
                    if (onscreen()) page = shown;
                    else shown.revoke();
                } catch {
                    if (valid()) notice("Impossible d’afficher la sélection de GIF.");
                    cancel();
                }
            }

            function change(url: string, offset: number) {
                if (selected.has(url)) selected.delete(url);
                else if (selected.size < maxSunbirdGifShareItems) selected.add(url);
                else return notice("Sélectionnez 1 000 GIF maximum pour cette team.");
                list(offset);
            }

            function preview(entry: typeof entries[number], image: SunbirdGifPreview, offset: number) {
                const { gif, label } = entry;
                show("Aperçu du favori Discord", button => [
                    { type: "text", text: label }, image,
                    { type: "buttons", buttons: [
                        button(selected.has(gif.url) ? "Retirer de la sélection" : "Ajouter à la sélection", () => change(gif.url, offset)),
                        button("Retour à la sélection", () => list(offset))
                    ] }
                ]);
            }

            function review() {
                const chosen = entries.filter(({ gif }) => selected.has(gif.url)).map(({ gif }) => gif);
                if (!chosen.length) return;
                if (JSON.stringify(chosen).length > maxSunbirdGifSelectionLength) {
                    return notice("Cette sélection dépasse la taille maximale d’un partage Teams GIF.");
                }
                finish(chosen);
            }

            function list(offset = 0) {
                const key = searchKey(query);
                const matches = entries.filter(({ gif, searchName }) => (!selectedOnly || selected.has(gif.url)) && searchName.includes(key));
                const lastPage = Math.max(0, Math.ceil(matches.length / pageSize) - 1);
                const start = Math.min(offset, lastPage * pageSize);
                show("Choisir mes favoris à partager", (button, onscreen) => {
                    const sections: Section[] = [
                        { type: "text", text: `${selected.size} GIF sélectionné${selected.size === 1 ? "" : "s"}` },
                        { type: "input", label: "Rechercher dans mes favoris", maxLength: maxSearchLength, initial: query, onSubmit(text) {
                            if (!onscreen()) return;
                            if (typeof text !== "string" || text.length > maxSearchLength || unsafeInput.test(text)) {
                                return notice("Saisissez une recherche sur une seule ligne.");
                            }
                            query = text.trim();
                            list();
                        } },
                        { type: "buttons", buttons: [
                            button(selectedOnly ? "Afficher tous les favoris" : "Afficher seulement ma sélection", () => { selectedOnly = !selectedOnly; list(); }),
                            ...(selected.size ? [button("Vérifier et publier la sélection", review)] : []),
                            button("Annuler", cancel)
                        ] }
                    ];
                    if (!matches.length) sections.push({
                        type: "text", text: query || selectedOnly ? "Aucun favori ne correspond à ce filtre." : "Aucun favori Discord partageable."
                    });
                    else for (const entry of matches.slice(start, start + pageSize)) {
                        const { gif, label } = entry;
                        const image = ui.supportsPageImages === true ? sunbirdGifPreview(gif) : undefined;
                        sections.push({ type: "buttons", buttons: [
                            button(`${selected.has(gif.url) ? "Retirer" : "Sélectionner"} ${label}`, () => change(gif.url, start)),
                            ...(image ? [button(`Aperçu ${label}`, () => preview(entry, image, start))] : [])
                        ] });
                    }
                    const nav: Button[] = [];
                    if (start) nav.push(button("Page précédente", () => list(start - pageSize)));
                    if (start < lastPage * pageSize) nav.push(button("Page suivante", () => list(start + pageSize)));
                    if (nav.length) sections.push({ type: "buttons", buttons: nav });
                    return sections;
                });
            }

            list();
        });
    }

    return { choose, revoke() { cancelActive?.(); } };
}
