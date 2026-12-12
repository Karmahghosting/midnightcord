/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

type Channel = { id: string; guild: string | null; };
type Place = { account: string; channel: Channel | undefined; };
type Bookmark = { channel: Channel; name?: string; };
type Folder = { name: string; items: Bookmark[]; };
type Collection = { loose: Bookmark[]; folders: Folder[]; };
type Location = { folder?: string; offset?: number; };
type View = { revoke(): void; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; title?: string; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type Action = (label: string, press: () => void) => Button;

interface Host {
    foreground(): Place | undefined;
    samePlace(place: Place): boolean;
    labels(account: string, channels: Channel[]): Promise<Map<string, string>>;
    read(key: string): unknown;
    write(key: string, value: Collection): void;
    open(options: { title: string; sections: Section[]; onClose(): void; }): View;
    navigate(place: Place, channel: Channel): void;
    note(text: string): void;
}

export const channelTabBookmarksLabel = "Ouvrir les favoris de salons";
const title = "Favoris de salons";
const prefix = "midnightcord.channel-tab-bookmarks.v1:";
const maxFolders = 12;
const maxBookmarks = 48;
const maxName = 48;
const pageSize = 6;
const unavailable = "Ce salon n’est plus disponible dans le cache du compte actif.";
const invalidName = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;

function name(value: unknown) {
    if (typeof value !== "string" || value.length > maxName || invalidName.test(value)) return;
    return value.trim() || undefined;
}

function count(collection: Collection) {
    return collection.loose.length + collection.folders.reduce((total, folder) => total + folder.items.length, 0);
}

function readCollection(raw: unknown): Collection {
    if (raw === undefined || raw === null) return { loose: [], folders: [] };
    if (!raw || typeof raw !== "object") throw new Error();
    const candidate = raw as Partial<Collection>;
    if (!Array.isArray(candidate.loose) || !Array.isArray(candidate.folders) || candidate.loose.length > maxBookmarks
        || candidate.folders.length > maxFolders) throw new Error();
    const ids = new Set<string>();
    function items(rows: Bookmark[]) {
        return rows.map(({ channel, name: label }) => {
            if (!isSnowflake(channel?.id) || (channel.guild !== null && !isSnowflake(channel.guild))
                || ids.has(channel.id) || ids.size >= maxBookmarks || (label !== undefined && name(label) !== label)) throw new Error();
            ids.add(channel.id);
            return { channel: { id: channel.id, guild: channel.guild }, ...(label && { name: label }) };
        });
    }
    const loose = items(candidate.loose);
    const names = new Set<string>();
    const folders = candidate.folders.map(folder => {
        if (!folder || !name(folder.name) || name(folder.name) !== folder.name || !Array.isArray(folder.items)
            || folder.items.length > maxBookmarks || names.has(folder.name.toLowerCase())) throw new Error();
        names.add(folder.name.toLowerCase());
        return { name: folder.name, items: items(folder.items) };
    });
    return { loose, folders };
}

function entries(collection: Collection, location: Location) {
    const result = location.folder === undefined ? collection.loose : collection.folders.find(folder => folder.name === location.folder)?.items;
    if (!result) throw new Error();
    return result;
}

export function createChannelTabBookmarks(host: Host) {
    let view: { handle?: View; } | undefined;
    let pending: object | undefined;

    function revoke() {
        const previous = view;
        view = undefined;
        try { previous?.handle?.revoke(); } catch { }
    }

    function close() { pending = undefined; revoke(); }

    function load(place: Place) { return readCollection(host.read(prefix + place.account)); }

    function run(place: Place, callback: (valid: () => boolean) => Promise<void>) {
        if (pending || !host.samePlace(place)) return;
        const ticket = pending = {};
        const valid = () => pending === ticket && host.samePlace(place);
        void callback(valid).catch(() => {
            if (valid()) host.note("Impossible de vérifier ou d’enregistrer les favoris de salons.");
        }).finally(() => { if (pending === ticket) pending = undefined; });
    }

    function present(place: Place, heading: string, sections: (action: Action, guard: () => boolean) => Section[]) {
        if (!host.samePlace(place)) return;
        revoke();
        const opened: NonNullable<typeof view> = view = {};
        const valid = () => view === opened && host.samePlace(place);
        const guard = () => {
            if (view === opened && !host.samePlace(place)) close();
            return valid() && !pending;
        };
        const action: Action = (label, press) => ({ label, onPress() { if (guard()) press(); } });
        try {
            const handle = host.open({ title: heading, sections: sections(action, guard), onClose() { if (view === opened) close(); } });
            if (valid()) opened.handle = handle;
            else handle.revoke();
        } catch { if (valid()) { close(); host.note("Impossible d’afficher les favoris de salons."); } }
    }

    async function show(place: Place, collection: Collection, location: Location, valid: () => boolean) {
        const list = entries(collection, location);
        const start = Math.min(location.offset ?? 0, Math.max(0, Math.ceil(list.length / pageSize) - 1) * pageSize);
        const shown = list.slice(start, start + pageSize);
        const names = shown.length ? await host.labels(place.account, shown.map(item => item.channel)) : new Map<string, string>();
        if (!valid()) return;
        const located = { ...location, offset: start };
        const back = (target: Location = located) => run(place, async current => show(place, load(place), target, current));
        present(place, location.folder ?? title, action => {
            const sections: Section[] = [];
            const controls: Button[] = [action("Ajouter le salon ouvert aux favoris", () => add(place, collection, located))];
            if (location.folder) {
                controls.push(action("Gérer le dossier", () => manageFolder(place, collection, located)),
                    action("Retour aux favoris", () => back({})));
            } else if (collection.folders.length < maxFolders) {
                controls.push(action("Créer un dossier de favoris", () => editFolder(place, collection, undefined)));
            }
            sections.push({ type: "buttons", buttons: controls });
            if (!location.folder) for (const folder of collection.folders) {
                sections.push({ type: "buttons", title: folder.name, buttons: [action("Ouvrir le dossier", () => back({ folder: folder.name }))] });
            }
            if (!list.length) sections.push({ type: "text", text: "Aucun favori dans cette liste." });
            for (const bookmark of shown) {
                const cached = names.get(bookmark.channel.id);
                const bookmarkName = bookmark.name ?? cached ?? "Salon indisponible";
                const buttons = [action("Gérer le favori", () => manageBookmark(place, collection, located, bookmark, bookmarkName))];
                if (cached) buttons.unshift(action("Ouvrir le favori", () => openBookmark(place, bookmark)));
                sections.push({ type: "buttons", title: bookmarkName + (cached || !bookmark.name ? "" : " · Salon indisponible"), buttons });
            }
            const navigation: Button[] = [];
            if (start > 0) navigation.push(action("Précédente", () => back({ ...located, offset: start - pageSize })));
            if (start + pageSize < list.length) navigation.push(action("Suivante", () => back({ ...located, offset: start + pageSize })));
            if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
            return sections;
        });
    }

    function change(place: Place, observed: Collection, location: Location, update: (next: Collection) => void) {
        run(place, async valid => {
            const latest = load(place);
            if (JSON.stringify(latest) !== JSON.stringify(observed)) return host.note("Cette liste a changé. Rouvre les favoris.");
            update(latest);
            if (!valid()) return;
            host.write(prefix + place.account, latest);
            await show(place, latest, location, valid);
        });
    }

    function add(place: Place, observed: Collection, location: Location) {
        const channel = place.channel;
        if (!channel) return host.note(unavailable);
        run(place, async valid => {
            const latest = load(place);
            if (JSON.stringify(latest) !== JSON.stringify(observed)) return host.note("Cette liste a changé. Rouvre les favoris.");
            if ([...latest.loose, ...latest.folders.flatMap(folder => folder.items)].some(item => item.channel.id === channel.id)) {
                return host.note("Ce salon est déjà dans tes favoris.");
            }
            if (count(latest) >= maxBookmarks) return host.note("Supprime un favori avant d’en ajouter un autre (48 maximum).");
            const verified = await host.labels(place.account, [channel]);
            if (!valid()) return;
            if (!verified.has(channel.id)) return host.note(unavailable);
            if (JSON.stringify(load(place)) !== JSON.stringify(observed)) return host.note("Cette liste a changé. Rouvre les favoris.");
            const list = entries(latest, location);
            list.push({ channel });
            host.write(prefix + place.account, latest);
            await show(place, latest, { ...location, offset: Math.floor((list.length - 1) / pageSize) * pageSize }, valid);
        });
    }

    function openBookmark(place: Place, bookmark: Bookmark) {
        run(place, async valid => {
            const verified = await host.labels(place.account, [bookmark.channel]);
            if (!valid()) return;
            const latest = load(place);
            if (!verified.has(bookmark.channel.id) || ![...latest.loose, ...latest.folders.flatMap(folder => folder.items)].some(item =>
                item.channel.id === bookmark.channel.id && item.channel.guild === bookmark.channel.guild)) return host.note(unavailable);
            close();
            host.navigate(place, bookmark.channel);
        });
    }

    function browse(location: Location = {}) {
        const place = host.foreground();
        if (place) run(place, async valid => show(place, load(place), location, valid));
    }

    function editFolder(place: Place, collection: Collection, existing?: string) {
        present(place, existing ?? "Créer un dossier de favoris", (action, guard) => [{
            type: "input", label: "Nom du dossier", initial: existing ?? "", maxLength: maxName,
            onSubmit(text) {
                if (!guard()) return;
                const nextName = name(text);
                if (!nextName) return host.note("Saisis un nom de dossier valide.");
                if (collection.folders.some(folder => folder.name !== existing && folder.name.toLowerCase() === nextName.toLowerCase())) {
                    return host.note("Ce nom de dossier est déjà utilisé.");
                }
                change(place, collection, { folder: nextName }, next => {
                    const folder = next.folders.find(item => item.name === existing);
                    if (folder) folder.name = nextName;
                    else next.folders.push({ name: nextName, items: [] });
                });
            }
        }, { type: "buttons", buttons: [action("Annuler", () => browse({ folder: existing }))] }]);
    }

    function manageFolder(place: Place, collection: Collection, location: Location) {
        const folder = location.folder;
        if (!folder) return;
        present(place, folder, action => [{ type: "buttons", buttons: [
            action("Renommer le dossier", () => editFolder(place, collection, folder)),
            action("Supprimer le dossier", () => present(place, "Supprimer le dossier", confirm => [
                { type: "text", text: "Les favoris de ce dossier seront déplacés à la racine." },
                { type: "buttons", buttons: [
                    confirm("Confirmer la suppression du dossier", () => change(place, collection, {}, next => {
                        const index = next.folders.findIndex(item => item.name === folder);
                        const [removed] = next.folders.splice(index, 1);
                        next.loose.push(...removed.items);
                    })),
                    confirm("Annuler", () => browse(location))
                ] }
            ])),
            action("Retour au dossier", () => browse(location))
        ] }]);
    }

    function manageBookmark(place: Place, collection: Collection, location: Location, bookmark: Bookmark, label: string) {
        const index = entries(collection, location).findIndex(item => item.channel.id === bookmark.channel.id);
        present(place, label, action => {
            const destinations: Location[] = [{}, ...collection.folders.map(folder => ({ folder: folder.name }))];
            const controls: Button[] = [action("Renommer le favori", () => present(place, label, (control, guard) => [{
                type: "input", label: "Nom du favori", initial: bookmark.name ?? "", maxLength: maxName,
                onSubmit(text) {
                    if (!guard()) return;
                    const label = name(text);
                    if (text !== "" && !label) return host.note("Saisis un nom de favori valide.");
                    change(place, collection, location, next => {
                        const item = entries(next, location)[index];
                        if (label) item.name = label;
                        else delete item.name;
                    });
                }
            }, { type: "buttons", buttons: [control("Annuler", () => browse(location))] }])),
            action("Retirer des favoris", () => change(place, collection, location, next => { entries(next, location).splice(index, 1); })),
            action("Retour à la liste", () => browse(location))];
            const list = entries(collection, location);
            for (const [label, position] of [["Déplacer avant", index - 1], ["Déplacer après", index + 1]] as const) {
                if (position < 0 || position >= list.length) continue;
                controls.push(action(label, () => change(place, collection, location, next => {
                    const items = entries(next, location);
                    [items[index], items[position]] = [items[position], items[index]];
                })));
            }
            const moves = destinations.filter(destination => destination.folder !== location.folder);
            return [{ type: "buttons", buttons: controls }, ...(moves.length ? [{
                type: "buttons" as const, title: "Déplacer dans un autre dossier", buttons: moves.map(destination =>
                    action(destination.folder ?? "Racine des favoris", () => change(place, collection, destination, next => {
                        const [moved] = entries(next, location).splice(index, 1);
                        entries(next, destination).push(moved);
                    })))
            }] : [])];
        });
    }

    return { browse: () => browse(), close };
}
