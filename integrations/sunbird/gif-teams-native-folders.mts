/*
 * Midnightcord folders over the Sunbird native favorites reader.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { GifInput } from "../../src/midnightcordplugins/gifTeams/types.js";
import { checksumSunbirdBytes, encodeSunbirdText } from "./cloud-crypto.mjs";
import { isCloudAccountId } from "./cloud-remembered.mjs";
import { resolveSunbirdCommandAccount } from "./command-account.mjs";
import {
    classicGifCollectionPrefix, classicGifItemPrefix,
    maxSunbirdGifFolderExportBytes, maxSunbirdGifFolderRestoreBytes, maxSunbirdGifSelectionLength, maxSunbirdGifShareItems, normalizeSunbirdGifRows,
    readSunbirdGifFolderExport, readSunbirdGifFolderRestore, sunbirdGifPreview, SunbirdGifFolderImportError, type SunbirdGifFolderSelection,
    type SunbirdGifPreview
} from "./gif-folder-import.mjs";
import { SunbirdGifTeamsError, type SunbirdOwnGifSharing } from "./gif-teams-client.mjs";
import { chooseSunbirdGifFolderMove } from "./gif-teams-native-folder-move.mjs";
import { maxSunbirdNativeFavoriteRows, readSunbirdNativeGifRows, SunbirdNativeGifError, type SunbirdNativeGifReader } from "./gif-teams-native-favorites.mjs";
import { confirmedNativeGifSelection } from "./gif-teams-native-selection.mjs";

type IsCurrent = () => boolean;
interface Folder { id: string; name: string; selected: string[]; }
interface FolderRegistry { version: 1; nextId: number; folders: Folder[]; }
interface FolderFollow {
    teams(accountId: string, folderId: string): string[];
    stop(accountId: string, folderId: string): boolean;
}
interface Storage { get(key: string): unknown; set(key: string, value: unknown): void; }
interface CommandContext { currentUserId?: string | null; channelId?: string | null; options?: Record<string, unknown>; reply(text: string): string; }
interface NameOption { name: string; description: string; type: "text"; required: boolean; minLength: number; maxLength: number; }
interface FileOption { name: string; description: string; type: "attachment"; required: true; }
interface PublishedFolderSource {
    teamId: string;
    suggestedName: string;
    read(): Promise<SunbirdOwnGifSharing>;
}
interface PickedGif { url: string; src?: string; width: number; height: number; }
interface FolderButton { label: string; onPress(): void; }
interface FolderActions {
    visible: IsCurrent;
    guard<T>(action: (value: T) => void): (value: T) => void;
    button(label: string, action: () => void): FolderButton;
}
interface DraftPlace { accountId: string; channelId: string; }
type FolderSection =
    | { type: "text"; text: string; }
    | { type: "buttons"; title?: string; buttons: FolderButton[]; }
    | { type: "input"; label: string; maxLength: number; initial?: string; onSubmit(text: string): void; }
    | SunbirdGifPreview;
interface FolderPage { revoke(): void; }
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
export interface SunbirdGifMenu {
    addGifAction?(options: { label: string; onPress(gif: PickedGif): void; }): () => void;
}
interface Host {
    storage?: Partial<Storage>;
    onAccountSwitch(listener: (userId: string) => void): void;
    onUnload(listener: () => void): void;
    commands?: { register?(command: {
        name: string; description: string; options: readonly (NameOption | FileOption)[];
        execute(args: string, context: CommandContext): Promise<void>;
    }): void; };
    ui: SunbirdGifMenu & {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        supportsPageImages?: boolean;
        openRevocablePage?(page: { title: string; sections: FolderSection[]; onClose?(): void; }): FolderPage;
        insertComposerForForeground?(draft: DraftPlace & { text: string; }): Promise<boolean>;
        copy?(text: string): void;
        choose?(sheet: { title: string; options: string[]; }): Promise<number>;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
}

const storagePrefix = "gifTeamsFolders.v1.";
const maxFolders = 32;
const maxName = 64;
const maxStoredSelections = 6_000;
const pageSize = 24;
const foldersPerPage = 8;
const gifsPerBrowsePage = 6;
const maxBrowseSearchLength = 128;
const unsafeBrowseText = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;
const invalidFolderName = "Choisissez un nom de dossier valide de 1 à 64 caractères.";
const fingerprintPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const classicEmptyCollectionImage = "https://c.tenor.com/YEG33HsLEaIAAAAC/parksandrec-oops.gif";
const exportAllTitle = "Sauvegarder tous mes dossiers GIF";
const restoreAllTitle = "Restaurer mes dossiers GIF";

export class SunbirdGifFolderRemovedError extends SunbirdNativeGifError {
    constructor() {
        super("Le dossier GIF n’est plus disponible. Sélectionnez un dossier avant de relancer le partage.");
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function folderName(input: unknown) {
    if (typeof input !== "string" || input.length > maxName) return;
    const name = input.normalize("NFC").trim();
    if (name.length && name.length <= maxName && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\uD800-\uDFFF\p{Bidi_Control}]/u.test(name)) return name;
}

function importedFolderName(name: string) {
    return name.startsWith(classicGifCollectionPrefix) ? name.slice(classicGifCollectionPrefix.length) : name;
}

function matchingFolder(folders: Folder[], name: string) {
    return folders.find(folder => folder.name.toLowerCase() === name.toLowerCase());
}

function newPublishedFolderName(folders: Folder[], suggestedName: string) {
    const base = folderName(suggestedName) ?? "GIF publiés";
    let name = base;
    for (let number = 2; matchingFolder(folders, name); number++) {
        const suffix = ` (${number})`;
        const shortened = base.slice(0, maxName - suffix.length).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
        name = shortened + suffix;
    }
    return name;
}

function unchangedFolder(folders: Folder[], original: Folder) {
    const current = folders.find(folder => folder.id === original.id);
    if (current?.name === original.name && JSON.stringify(current.selected) === JSON.stringify(original.selected)) return current;
}

function fingerprint(ascii: string) {
    return checksumSunbirdBytes(Uint8Array.from(ascii, letter => letter.charCodeAt(0)));
}

function validFolderId(id: unknown, nextId: number): id is string {
    if (typeof id !== "string") return false;
    if (id.startsWith("l")) return id.length === 44 && fingerprintPattern.test(id.slice(1));
    if (!/^f[1-9]\d{0,15}(?![\s\S])/.test(id)) return false;
    const sequence = Number(id.slice(1));
    return Number.isSafeInteger(sequence) && sequence < nextId;
}

function readRegistry(value: unknown): FolderRegistry {
    if (value === undefined || value === null) return { version: 1, nextId: 1, folders: [] };
    const legacy = Array.isArray(value);
    const object = isRecord(value) ? value : undefined;
    const rows = legacy ? value : object?.folders;
    const nextId = legacy ? 1 : object?.nextId;
    const invalid = () => new SunbirdNativeGifError("Les dossiers GIF de ce compte sont illisibles.");
    if ((!legacy && object?.version !== 1) || !Array.isArray(rows) || rows.length > maxFolders
        || typeof nextId !== "number" || !Number.isSafeInteger(nextId) || nextId < 1) throw invalid();
    const folders: Folder[] = [];
    let remaining = maxStoredSelections;
    for (const row of rows) {
        if (!isRecord(row)) throw invalid();
        const name = folderName(row.name);
        const { selected } = row;
        if (!name || name !== row.name || matchingFolder(folders, name) || !Array.isArray(selected)
            || selected.length > maxSunbirdGifShareItems || selected.length > remaining
            || !selected.every(item => typeof item === "string" && item.length === 43 && fingerprintPattern.test(item))
            || new Set(selected).size !== selected.length) throw invalid();
        // Legacy folders acquire the same identity before and after the first write.
        const id = legacy ? "l" + fingerprint(encodeURIComponent(name)) : row.id;
        if (!validFolderId(id, nextId) || folders.some(folder => folder.id === id)) throw invalid();
        remaining -= selected.length;
        folders.push({ id, name, selected: [...selected] });
    }
    return { version: 1, nextId, folders };
}

function label(gif: GifInput) {
    // Omit query parameters from local labels, including media proxy parameters.
    const path = gif.url.split("?", 1)[0].replace(/^https:\/\//, "");
    let decoded = path;
    try { decoded = decodeURIComponent(path); } catch { }
    return Array.from(decoded).map(char => unsafeBrowseText.test(char) ? " " : char).slice(0, 130).join("");
}

function browseSearchKey(value: string) {
    return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

export function registerSunbirdGifFolders(host: Host, reader: SunbirdNativeGifReader, accountIsCurrent: (accountId: string) => boolean, follow?: FolderFollow) {
    if (typeof host.storage?.get !== "function" || typeof host.storage.set !== "function"
        || typeof host.ui.choose !== "function" || typeof host.ui.showSheet !== "function") return;
    const get = host.storage.get.bind(host.storage);
    const set = host.storage.set.bind(host.storage);
    const choose = host.ui.choose.bind(host.ui);
    const showSheet = host.ui.showSheet.bind(host.ui);
    const offerFile = typeof host.ui.offerFileDownload === "function" ? host.ui.offerFileDownload.bind(host.ui) : undefined;
    const chooseLocalFile = typeof host.ui.chooseLocalFile === "function" && typeof host.ui.currentPlace === "function"
        ? host.ui.chooseLocalFile.bind(host.ui) : undefined;
    const insertComposer = host.ui.supportsRevocablePageOnClose === true && typeof host.ui.insertComposerForForeground === "function"
        ? host.ui.insertComposerForForeground.bind(host.ui) : undefined;
    const copy = typeof host.ui.copy === "function" ? host.ui.copy.bind(host.ui) : undefined;

    function foregroundDraft(accountId: string): DraftPlace | undefined {
        try {
            const place = host.ui.currentPlace?.();
            if (place?.currentUserId === accountId && isCloudAccountId(place.channelId)) return { accountId, channelId: place.channelId };
        } catch { }
    }

    // Each polling pass shares its normalized GIF objects between active folders.
    const fingerprints = new WeakMap<GifInput, string>();
    function favoriteFingerprint(gif: GifInput) {
        let value = fingerprints.get(gif);
        if (value === undefined) {
            value = fingerprint(gif.url);
            fingerprints.set(gif, value);
        }
        return value;
    }

    function favoritesInFolder(folder: Folder, gifs: readonly GifInput[]) {
        const selected = new Set(folder.selected);
        return gifs.filter(gif => selected.has(favoriteFingerprint(gif)));
    }

    async function matchingFavorites(accountId: string, valid: IsCurrent, gifs: readonly GifInput[]) {
        const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
        if (!snapshot || !valid()) return;
        const favorites = new Map(snapshot.gifs.map(gif => [gif.url, gif]));
        return matchingFingerprints(gifs, favorites);
    }

    function matchingFingerprints(gifs: readonly GifInput[], favorites: ReadonlyMap<string, GifInput>) {
        return gifs.flatMap(({ url }) => {
            const match = favorites.get(url);
            return match ? [favoriteFingerprint(match)] : [];
        });
    }

    let active = true;
    let pending: object | undefined;
    let exporting = false;
    let accountGeneration = 0;
    let managementView = 0;
    let managementPage: FolderPage | undefined;
    let removeGifAction: (() => void) | undefined;
    const openManagementPage = typeof host.ui.openRevocablePage === "function" && typeof host.ui.currentPlace === "function"
        ? host.ui.openRevocablePage.bind(host.ui) : undefined;
    host.onAccountSwitch(() => {
        pending = undefined;
        accountGeneration++;
        revokeManagement();
    });
    host.onUnload(() => {
        active = false;
        pending = undefined;
        revokeManagement();
        try { removeGifAction?.(); } catch { }
    });

    function revokeManagement() {
        managementView++;
        const page = managementPage;
        managementPage = undefined;
        try { page?.revoke(); } catch { }
    }

    function load(accountId: string) {
        return readRegistry(get(storagePrefix + accountId));
    }

    function save(accountId: string, registry: FolderRegistry) {
        if (registry.folders.reduce((count, folder) => count + folder.selected.length, 0) > maxStoredSelections) {
            throw new SunbirdNativeGifError("Vos dossiers ont atteint la limite de sélections enregistrées.");
        }
        set(storagePrefix + accountId, registry);
    }

    function checkNewFolder(registry: FolderRegistry, name: string) {
        if (matchingFolder(registry.folders, name)) throw new SunbirdNativeGifError("Un dossier porte déjà ce nom.");
        if (registry.folders.length >= maxFolders) throw new SunbirdNativeGifError("Vous avez atteint la limite de 32 dossiers GIF.");
        if (registry.nextId === Number.MAX_SAFE_INTEGER) throw new SunbirdNativeGifError("Impossible de créer un nouveau dossier GIF sur ce compte.");
    }

    function createFolder(accountId: string, name: string, selected: string[] = []) {
        const registry = load(accountId);
        checkNewFolder(registry, name);
        const id = "f" + registry.nextId;
        registry.folders.push({ id, name, selected });
        registry.nextId++;
        save(accountId, registry);
        return id;
    }

    function accountAvailable(accountId: string, generation: number) {
        return active && generation === accountGeneration && accountIsCurrent(accountId);
    }

    function automaticSharingSource(accountId: string, id: string, generation: number) {
        if (!isCloudAccountId(accountId) || !validFolderId(id, Number.MAX_SAFE_INTEGER)) return;

        function findFolder() {
            if (!accountAvailable(accountId, generation)) return;
            try {
                const folder = load(accountId).folders.find(item => item.id === id);
                if (accountAvailable(accountId, generation)) return folder;
            } catch { }
        }

        const folder = findFolder();
        if (!folder) return;
        let removed = false;
        return {
            id,
            name: folder.name,
            select(gifs: readonly GifInput[]) {
                const current = !removed && findFolder();
                if (!current) {
                    removed = true;
                    throw new SunbirdGifFolderRemovedError();
                }
                return favoritesInFolder(current, gifs);
            }
        };
    }

    async function chooseFolderFrom(folders: Folder[], title: string, valid: IsCurrent) {
        const choice = await choose({
            title,
            options: folders.map(folder => `${folder.name} · ${folder.selected.length} GIF`)
        });
        if (valid() && Number.isInteger(choice)) return folders[choice];
    }

    function chooseFolder(accountId: string, valid: IsCurrent, publish = false) {
        const folders = load(accountId).folders.filter(folder => !publish || folder.selected.length > 0);
        if (!folders.length) throw new SunbirdNativeGifError(publish
            ? "Ajoutez d’abord des favoris à un dossier avec /midnightcord-dossier-modifier."
            : "Créez d’abord un dossier avec /midnightcord-dossier-creer.");
        return chooseFolderFrom(folders, publish ? "Dossier de GIF à partager" : "Mes dossiers GIF", valid);
    }

    async function editFolder(accountId: string, valid: IsCurrent, selectedFolder?: Folder) {
        const folder = selectedFolder ?? await chooseFolder(accountId, valid);
        if (!folder || !valid()) return;
        if (selectedFolder && !unchangedFolder(load(accountId).folders, selectedFolder)) {
            return "Le dossier a changé. Rouvrez-le pour modifier la sélection.";
        }
        const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
        if (!snapshot || !valid()) return;
        const items = snapshot.gifs.map(gif => ({ id: favoriteFingerprint(gif), name: label(gif) }));
        const kept = new Set(folder.selected);
        const available = new Set(items.map(item => item.id));
        if (!items.length && !kept.size) return "Aucun favori GIF disponible dans Discord.";
        let offset = 0;
        while (valid()) {
            const missing = [...kept].filter(id => !available.has(id));
            const choices = [
                { label: "Enregistrer", action: "save" },
                { label: "Annuler", action: "cancel" },
                ...(missing.length ? [{ label: `Retirer les GIF absents · ${missing.length}`, action: "remove-missing" }] : []),
                ...(offset ? [{ label: "Page précédente", action: "previous" }] : []),
                ...(offset + pageSize < items.length ? [{ label: "Page suivante", action: "next" }] : []),
                ...items.slice(offset, offset + pageSize).map(item => ({ label: `${kept.has(item.id) ? "✓ " : ""}${item.name}`, action: item.id }))
            ];
            const selected = await choose({
                title: `${folder.name} · ${kept.size} GIF sélectionnés · Page ${offset / pageSize + 1}`,
                options: choices.map(choice => choice.label)
            });
            if (!valid() || !Number.isInteger(selected)) return;
            const action = choices[selected]?.action;
            if (!action || action === "cancel") return;
            if (action === "previous") offset -= pageSize;
            else if (action === "next") offset += pageSize;
            else if (action === "remove-missing") {
                for (const id of missing) kept.delete(id);
            } else if (action === "save") {
                if ((await reader.me())?.id !== accountId || !valid()) return;
                const registry = load(accountId);
                const current = unchangedFolder(registry.folders, folder);
                if (!current) return "Le dossier a changé. Rouvrez-le pour modifier la sélection.";
                current.selected = [...kept];
                save(accountId, registry);
                return `Dossier enregistré · ${kept.size} GIF.`;
            } else if (kept.has(action)) kept.delete(action);
            else if (kept.size < maxSunbirdGifShareItems) kept.add(action);
            else await showSheet({
                title: folder.name,
                text: "Le dossier ne peut pas contenir plus de 1 000 GIF. Retirez d’abord un élément.",
                options: ["Revenir au dossier"]
            });
        }
    }

    async function importFolder(accountId: string, valid: IsCurrent, file: unknown, desiredName?: unknown, owned = false) {
        try {
            let exported;
            try {
                if (!valid()) return;
                exported = readSunbirdGifFolderExport(file);
            } finally {
                if (owned && file instanceof Uint8Array) file.fill(0);
            }
            const folders = exported.folders.filter(folder => folder.count > 0);
            if (!folders.length) return "Cet export ne contient aucun dossier GIF à importer.";
            const chosen = await choose({
                title: "Dossier GifCollections à importer",
                options: folders.map(({ name, count }) => `${name.replace(/[\uD800-\uDFFF]/gu, "�")} · ${count} GIF`)
            });
            const selectedFolder = Number.isSafeInteger(chosen) ? folders[chosen] : undefined;
            if (!selectedFolder || !valid()) return;
            const name = folderName(desiredName ?? importedFolderName(selectedFolder.name));
            if (!name) return "Renseignez l’option nom pour choisir un nom de dossier valide de 1 à 64 caractères.";
            checkNewFolder(load(accountId), name);
            const { gifs, skipped } = exported.selectFolder(selectedFolder.index);

            const selected = await matchingFavorites(accountId, valid, gifs);
            if (!selected || !valid()) return;
            if (!selected.length) return "Aucun GIF de ce dossier ne figure dans les favoris Discord partageables de ce compte.";
            const omitted = gifs.length - selected.length + skipped;
            const confirmed = await showSheet({
                title: name,
                text: `${selected.length} GIF déjà dans vos favoris Discord seront rangés dans un nouveau dossier sur cet appareil.`
                    + (omitted ? `\n${omitted} GIF absents ou non partageables seront ignorés.` : ""),
                options: ["Créer le dossier", "Annuler"]
            });
            if (confirmed !== 0 || !valid()) return;
            const latest = await matchingFavorites(accountId, valid, gifs);
            if (!latest || !valid()) return;
            if (JSON.stringify(latest) !== JSON.stringify(selected)) return "Les favoris Discord ont changé. Relancez l’import pour vérifier la sélection.";
            createFolder(accountId, name, latest);
            return `Dossier importé · ${latest.length} GIF.`;
        } catch (error) {
            if (error instanceof SunbirdGifFolderImportError) return error.message;
            throw error;
        }
    }

    async function restoreClassicFolders(accountId: string, valid: IsCurrent, baseline: FolderRegistry, incoming: SunbirdGifFolderSelection[]) {
        if (!incoming.length) return "Cette sauvegarde Classic ne contient aucun dossier GIF à importer.";
        if (baseline.folders.length + incoming.length > maxFolders) return "Vous pouvez conserver jusqu’à 32 dossiers GIF sur ce compte.";
        if (!Number.isSafeInteger(baseline.nextId + incoming.length)) return "Impossible de recréer les identifiants des dossiers GIF.";

        const selectedCount = incoming.reduce((total, item) => total + item.gifs.length, 0);
        if (baseline.folders.reduce((total, item) => total + item.selected.length, selectedCount) > maxStoredSelections) {
            return "Ce fichier dépasse la limite de sélections enregistrées.";
        }
        const skipped = incoming.reduce((total, item) => total + item.skipped + item.duplicates, 0);
        const oldRegistry = JSON.stringify(baseline);
        const folders = [...baseline.folders];
        let nextId = baseline.nextId;
        for (const folder of incoming) {
            const name = folderName(folder.name);
            if (!name) return invalidFolderName;
            folders.push({ id: "f" + nextId++, name: newPublishedFolderName(folders, name), selected: folder.gifs.map(favoriteFingerprint) });
        }

        let absent: number | undefined = 0;
        if (selectedCount) {
            try {
                const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                if (!snapshot || !valid()) return;
                const visible = new Set(snapshot.gifs.map(favoriteFingerprint));
                absent = folders.slice(baseline.folders.length).reduce((total, folder) => total + folder.selected.filter(id => !visible.has(id)).length, 0);
            } catch (error) {
                if (!(error instanceof SunbirdNativeGifError)) throw error;
                absent = undefined;
            }
        }
        const changed = "Vos dossiers ont changé. Relancez l’import pour vérifier la sauvegarde.";
        if (!valid()) return;
        if (JSON.stringify(load(accountId)) !== oldRegistry) return changed;
        const choice = await showSheet({
            title: "Importer mes dossiers GIF Classic",
            text: [
                "Ajouter les dossiers suivants depuis la sauvegarde de ce compte Discord ?",
                ...folders.slice(baseline.folders.length).map(folder => `${folder.name} · ${folder.selected.length} GIF`),
                ...(absent === 1 ? ["1 GIF absent reste dans son dossier. Il sera visible quand il figurera dans vos favoris Discord."] : []),
                ...(absent && absent > 1 ? [`${absent} GIF absents restent dans les dossiers. Ils seront visibles quand ils figureront dans vos favoris Discord.`] : []),
                ...(absent === undefined ? ["Les GIF seront visibles dans les dossiers quand ils figureront dans vos favoris Discord."] : []),
                ...(skipped === 1 ? ["1 lien en double ou non partageable sera ignoré."] : []),
                ...(skipped > 1 ? [`${skipped} liens en double ou non partageables seront ignorés.`] : []),
                "Les autorisations de partage sont propres à chaque appareil."
            ].join("\n"),
            options: ["Importer mes dossiers", "Annuler"]
        });
        if (choice !== 0 || !valid() || (await reader.me())?.id !== accountId || !valid()) return;
        if (JSON.stringify(load(accountId)) !== oldRegistry) return changed;
        save(accountId, { version: 1, nextId, folders });
        return `Dossiers GIF Classic importés · ${incoming.length} dossier${incoming.length === 1 ? "" : "s"}, ${selectedCount} GIF.`;
    }

    async function restoreFolders(accountId: string, valid: IsCurrent) {
        if (!chooseLocalFile || !valid()) return;
        const baseline = load(accountId);
        const original = JSON.stringify(baseline);
        let bytes: Uint8Array | null;
        try { bytes = await chooseLocalFile({ maxBytes: maxSunbirdGifFolderRestoreBytes }); }
        catch { return "Impossible d’ouvrir la sauvegarde de dossiers GIF."; }
        if (!bytes) return;
        let exported;
        try {
            if (!valid()) return;
            exported = readSunbirdGifFolderRestore(bytes, accountId);
        } catch (error) {
            if (error instanceof SunbirdGifFolderImportError) return error.message;
            throw error;
        } finally { bytes.fill(0); }
        const incoming = exported.folders;
        if (exported.classic) return restoreClassicFolders(accountId, valid, baseline, incoming);
        if (incoming.length > maxFolders) return "Ce fichier dépasse la limite de 32 dossiers GIF.";
        if (!Number.isSafeInteger(baseline.nextId + incoming.length)) return "Impossible de recréer les identifiants des dossiers GIF.";
        const names: string[] = [];
        const used = new Set<string>();
        for (const folder of incoming) {
            const name = folderName(importedFolderName(folder.name));
            const key = name?.toLowerCase();
            if (!name || !key || used.has(key)) return "Ce fichier contient un nom de dossier invalide ou utilisé plusieurs fois.";
            used.add(key);
            names.push(name);
        }
        if (JSON.stringify(load(accountId)) !== original) return "Vos dossiers ont changé. Relancez la restauration pour vérifier la sauvegarde.";

        async function resolveFavorites() {
            if (!incoming.some(folder => folder.gifs.length)) {
                if ((await reader.me())?.id === accountId && valid()) return incoming.map(() => []);
                return;
            }
            const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
            if (!snapshot || !valid()) return;
            const favorites = new Map(snapshot.gifs.map(gif => [gif.url, gif]));
            return incoming.map(({ gifs }) => matchingFingerprints(gifs, favorites));
        }

        const selected = await resolveFavorites();
        if (!selected || !valid()) return;
        const selectedCount = selected.reduce((total, picks) => total + picks.length, 0);
        if (selectedCount > maxStoredSelections) return "Ce fichier dépasse la limite de sélections enregistrées.";
        const receivedCount = incoming.reduce((total, item) => total + item.gifs.length + item.skipped + item.duplicates, 0);
        const omitted = receivedCount - selectedCount;
        const replacement = selected.map((items, index) => `${names[index]} · ${items.length} GIF`).join("\n");
        const choice = await showSheet({
            title: restoreAllTitle,
            text: `Remplacer vos dossiers locaux (${baseline.folders.length}) par ceux du fichier (${incoming.length}) ?`
                + "\nVos favoris Discord et les collections déjà publiées dans vos teams restent disponibles."
                + (baseline.folders.length ? "\nLes synchronisations liées à vos anciens dossiers devront être reconfigurées." : "")
                + (omitted === 1 ? "\n1 GIF absent, non partageable ou en double sera ignoré."
                    : omitted ? `\n${omitted} GIF absents, non partageables ou en double seront ignorés.` : "")
                + (replacement ? "\n\n" + replacement : "\n\nCe fichier ne contient aucun dossier."),
            options: ["Remplacer mes dossiers", "Annuler"]
        });
        if (choice !== 0 || !valid()) return;
        const latest = await resolveFavorites();
        if (!latest || !valid()) return;
        if (JSON.stringify(load(accountId)) !== original || JSON.stringify(latest) !== JSON.stringify(selected)) {
            return "Les favoris ou les dossiers ont changé. Relancez la restauration pour revoir la sélection.";
        }
        let nextId = baseline.nextId;
        const folders = latest.map((items, index) => ({ id: "f" + nextId++, name: names[index], selected: items }));
        if (!valid()) return;
        save(accountId, { version: 1, nextId, folders });
        return `Dossiers GIF restaurés · ${folders.length} dossier${folders.length === 1 ? "" : "s"}, ${selectedCount} GIF.`;
    }

    async function moveBetweenFolders(accountId: string, valid: IsCurrent) {
        const { folders } = load(accountId);
        if (folders.length < 2) return "Créez deux dossiers GIF pour pouvoir déplacer des favoris entre eux.";
        const sources = folders.filter(folder => folder.selected.length > 0);
        if (!sources.length) return "Aucun dossier ne contient de GIF à déplacer.";
        const source = await chooseFolderFrom(sources, "Dossier de départ", valid);
        if (!source || !valid()) return;
        const destination = await chooseFolderFrom(folders.filter(folder => folder.id !== source.id), "Dossier de destination", valid);
        if (!destination || !valid()) return;

        const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
        if (!snapshot || !valid()) return;
        const selected = new Set(source.selected);
        const favorites = new Map<string, string>();
        for (const gif of snapshot.gifs) {
            const id = favoriteFingerprint(gif);
            if (selected.has(id)) favorites.set(id, label(gif));
        }
        if (!favorites.size) return "Aucun GIF de ce dossier ne figure encore dans vos favoris Discord.";
        const move = await chooseSunbirdGifFolderMove({ source, destination, favorites, valid, choose, showSheet });
        if (!move || !valid()) return;
        const currentFavorites = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
        if (!currentFavorites || !valid()) return;
        const moved = new Set(move.ordered);
        const remainingFavorites = new Set(currentFavorites.gifs.map(favoriteFingerprint));
        if (move.ordered.some(id => !remainingFavorites.has(id))) {
            return "Les favoris Discord ont changé. Vérifiez la sélection avant de déplacer vos GIF.";
        }
        const registry = load(accountId);
        const from = unchangedFolder(registry.folders, source);
        const to = unchangedFolder(registry.folders, destination);
        if (!from || !to) return "Un dossier a changé. Vérifiez son contenu avant de déplacer vos GIF.";
        from.selected = from.selected.filter(id => !moved.has(id));
        to.selected = [...to.selected, ...move.added];
        save(accountId, registry);
        return `GIF déplacés · ${moved.size}.`;
    }

    async function restorePublishedFolder(accountId: string, valid: IsCurrent, { teamId, suggestedName, read }: PublishedFolderSource) {
        const before = await read();
        if (!valid()) return;
        if (before.teamId !== teamId) return "Ce partage ne correspond plus à la team sélectionnée.";
        if (before.mode === "off" || !before.gifs.length) return "Vous n’avez aucun GIF publié à récupérer dans cette team.";
        if (before.gifs.length > maxSunbirdGifShareItems) return "Ce partage dépasse la limite de 1 000 GIF par dossier.";
        const { gifs, skipped, duplicates } = normalizeSunbirdGifRows(before.gifs);
        if (!gifs.length) return "Vous n’avez aucun GIF publié à récupérer dans cette team.";
        const publishedUrls = before.gifs.map(gif => gif.url);
        const selected = gifs.map(favoriteFingerprint);
        const registry = load(accountId);
        const baseline = JSON.stringify(registry);
        const name = newPublishedFolderName(registry.folders, suggestedName);
        checkNewFolder(registry, name);
        if (registry.folders.reduce((count, folder) => count + folder.selected.length, selected.length) > maxStoredSelections) {
            return "Vos dossiers ont atteint la limite de sélections enregistrées.";
        }

        let available: number | undefined;
        try {
            const matches = await matchingFavorites(accountId, valid, gifs);
            if (!matches) return;
            available = matches.length;
        } catch (error) {
            if (!(error instanceof SunbirdNativeGifError)) throw error;
        }
        if (!valid()) return;
        const changed = "Vos dossiers ont changé. Relancez la récupération avant de créer le dossier.";
        if (JSON.stringify(load(accountId)) !== baseline) return changed;
        const omitted = before.skipped + skipped + duplicates;
        const absent = available === undefined ? undefined : selected.length - available;
        const choice = await showSheet({
            title: name,
            text: [
                selected.length === 1 ? "Un GIF publié sera conservé dans un nouveau dossier sur cet appareil."
                    : `${selected.length} GIF publiés seront conservés dans un nouveau dossier sur cet appareil.`,
                available === 1 ? "1 GIF déjà dans vos favoris Discord est disponible immédiatement."
                    : available ? `${available} GIF déjà dans vos favoris Discord sont disponibles immédiatement.` : "",
                absent === undefined ? "Les GIF seront visibles dans le dossier quand ils figureront dans vos favoris Discord."
                    : absent === 1 ? "1 GIF absent sera visible quand il figurera dans vos favoris Discord."
                        : absent ? `${absent} GIF absents seront visibles quand ils figureront dans vos favoris Discord.` : "",
                omitted === 1 ? "1 lien en double ou non partageable sera ignoré."
                    : omitted ? `${omitted} liens en double ou non partageables seront ignorés.` : ""
            ].filter(Boolean).join("\n"),
            options: ["Créer le dossier", "Annuler"]
        });
        if (choice !== 0 || !valid()) return;
        const latest = await read();
        if (!valid()) return;
        if (latest.teamId !== teamId || latest.revision !== before.revision || latest.mode !== before.mode
            || latest.skipped !== before.skipped || latest.gifs.length !== publishedUrls.length
            || latest.gifs.some((gif, index) => gif.url !== publishedUrls[index])) {
            return "Votre partage a changé. Relancez la récupération pour vérifier la sélection.";
        }
        // The confirmation covers the published collection's fingerprints, not its temporary availability in the picker.
        if ((await reader.me())?.id !== accountId || !valid()) return;
        if (JSON.stringify(load(accountId)) !== baseline) return changed;
        createFolder(accountId, name, selected);
        return `Dossier créé · ${selected.length} GIF.`;
    }

    const nameOption: NameOption = { name: "nom", description: "Nom du dossier GIF", type: "text", required: true, minLength: 1, maxLength: maxName };
    async function runForAccount(accountId: string, current: IsCurrent,
        run: (valid: IsCurrent) => string | undefined | Promise<string | undefined>, report: (text: string) => void) {
        if (!active || !accountIsCurrent(accountId) || !current()) return;
        if (pending) return report("Une modification de dossier est déjà en cours.");
        const ticket = {};
        pending = ticket;
        const valid = () => active && pending === ticket && accountIsCurrent(accountId) && current();
        try {
            if ((await reader.me())?.id !== accountId || !valid()) return;
            const message = await run(valid);
            if (message && valid()) report(message);
        } catch (error) {
            if (valid()) report(error instanceof SunbirdNativeGifError || error instanceof SunbirdGifTeamsError
                ? error.message : "Impossible de gérer les dossiers GIF.");
        } finally {
            if (pending === ticket) pending = undefined;
        }
    }

    function renameFolder(accountId: string, requested: Folder, input: unknown) {
        const replacement = folderName(input);
        if (!replacement) return invalidFolderName;
        const registry = load(accountId);
        const folder = unchangedFolder(registry.folders, requested);
        if (!folder) return "Le dossier a changé. Rouvrez-le pour le renommer.";
        if (folder.name === replacement) return "Le dossier porte déjà ce nom.";
        const existing = matchingFolder(registry.folders, replacement);
        if (existing && existing !== folder) return "Un dossier porte déjà ce nom.";
        folder.name = replacement;
        save(accountId, registry);
        return "Dossier renommé.";
    }

    async function deleteFolder(accountId: string, valid: IsCurrent, folder: Folder) {
        const choice = await showSheet({
            title: folder.name,
            text: "Ce dossier sera retiré de cet appareil. Vos favoris Discord et vos partages existants seront conservés.",
            options: ["Supprimer le dossier", "Annuler"]
        });
        if (choice !== 0 || !valid() || (await reader.me())?.id !== accountId || !valid()) return;
        const registry = load(accountId);
        const current = unchangedFolder(registry.folders, folder);
        if (!current) return "Le dossier a changé. Vérifiez son contenu avant de le supprimer.";
        registry.folders = registry.folders.filter(item => item !== current);
        save(accountId, registry);
        return "Dossier supprimé.";
    }

    async function detachFolder(accountId: string, folder: Folder, teams: readonly string[], valid: IsCurrent) {
        if (!follow) return;
        const sameTeams = () => follow.teams(accountId, folder.id).join(",") === teams.join(",");
        const scopeChanged = "Les suivis de ce dossier ont changé. Rouvrez-le pour vérifier leur état.";
        if (!unchangedFolder(load(accountId).folders, folder) || !sameTeams()) return scopeChanged;
        const confirmation = await showSheet({
            title: "Arrêter le suivi local de ce dossier",
            text: `Les futurs changements de « ${folder.name} » ne seront plus synchronisés depuis cet appareil avec `
                + (teams.length === 1 ? "sa team." : `ses ${teams.length} teams.`)
                + " Les GIF déjà partagés restent accessibles dans les teams.",
            options: ["Arrêter le suivi local", "Annuler"]
        });
        if (confirmation !== 0 || !valid() || (await reader.me())?.id !== accountId || !valid()) return;
        if (!unchangedFolder(load(accountId).folders, folder) || !sameTeams()) return scopeChanged;
        return follow.stop(accountId, folder.id) ? "Le suivi local du dossier est arrêté." : "Impossible d’arrêter le suivi local de ce dossier.";
    }

    function buildFolderExport(folders: readonly Folder[], favorites: readonly GifInput[]) {
        const byFingerprint = new Map(favorites.map(gif => [favoriteFingerprint(gif), gif]));
        const parts = [];
        let size = '{"collections":[]}\n'.length;
        let count = 0;
        for (const folder of folders) {
            const gifs = folder.selected.flatMap(id => {
                const gif = byFingerprint.get(id);
                return gif ? [{ id: classicGifItemPrefix + fingerprint(folder.id + ":" + id), ...gif }] : [];
            });
            const cover = gifs.findLast(gif => gif.src);
            const part = JSON.stringify({
                type: "Category", name: classicGifCollectionPrefix + folder.name,
                src: cover?.src ?? classicEmptyCollectionImage, format: cover?.format ?? 1, gifs
            });
            size += part.length + (parts.length ? 1 : 0);
            if (size > maxSunbirdGifFolderExportBytes) return;
            parts.push(part);
            count += gifs.length;
        }
        return { json: '{"collections":[' + parts.join(",") + "]}\n", count };
    }

    async function exportFolders(accountId: string, valid: IsCurrent, folder?: Folder) {
        if (!offerFile || !valid()) return;
        if (exporting) return "Un export de dossier est déjà en cours.";
        exporting = true;
        let data: Uint8Array | undefined;
        try {
            const baseline = load(accountId);
            const folders = folder ? [folder] : baseline.folders;
            const unchanged = () => {
                const current = load(accountId);
                return folder ? Boolean(unchangedFolder(current.folders, folder)) : JSON.stringify(current) === JSON.stringify(baseline);
            };
            const total = folders.reduce((count, item) => count + item.selected.length, 0);
            const snapshot = async () => {
                if (total) return readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                if ((await reader.me())?.id === accountId && valid()) return { gifs: [] };
            };
            if (!folders.length) return "Aucun dossier GIF à sauvegarder.";
            const observed = await snapshot();
            if (!observed || !valid()) return;
            if (!unchanged()) return "Vos dossiers ont changé. Relancez l’export pour revoir la sélection.";
            const archive = buildFolderExport(folders, observed.gifs);
            if (folder && archive?.count === 0) return "Aucun GIF de ce dossier ne figure encore dans vos favoris partageables.";
            data = archive && encodeSunbirdText(archive.json, maxSunbirdGifFolderExportBytes);
            if (!data || !archive) return "Cet export dépasse la limite de 1 Mio du format d’import.";
            const missing = total - archive.count;
            const choice = await showSheet({
                title: folder ? "Exporter ce dossier GIF" : exportAllTitle,
                text: (folder ? `L’export GifCollections contiendra ${archive.count} GIF du dossier « ${folder.name} ».`
                    : `L’export GifCollections contiendra ${folders.length} dossiers et ${archive.count} GIF.`)
                    + (missing === 1 ? " Un GIF est absent des favoris partageables."
                        : missing ? ` ${missing} GIF sont absents des favoris partageables.` : ""),
                options: ["Choisir où enregistrer", "Annuler"]
            });
            if (choice !== 0 || !valid()) return;
            const latest = await snapshot();
            if (!latest || !valid()) return;
            if (!unchanged() || buildFolderExport(folders, latest.gifs)?.json !== archive.json) {
                return "Les favoris ou le dossier ont changé. Relancez l’export pour revoir la sélection.";
            }
            const result = await offerFile({ filename: "gif-collections.json", data });
            if (!valid() || result === "cancelled") return;
            if (result === "saved") return folder ? "Dossier GIF exporté." : "Dossiers GIF sauvegardés.";
            if (result === "exists") return "Ce fichier existe déjà. Choisissez un autre nom.";
            return "Impossible d’enregistrer le dossier GIF.";
        } finally {
            data?.fill(0);
            exporting = false;
        }
    }

    async function readPickedFavorite(picked: PickedGif, accountId: string, valid: IsCurrent) {
        const candidate = normalizeSunbirdGifRows([picked]).gifs[0];
        if (!candidate) throw new SunbirdNativeGifError("Ce GIF ne peut pas être rangé dans un dossier de partage.");
        const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
        if (!snapshot || !valid()) return;
        const favorite = snapshot.gifs.find(gif => gif.url === candidate.url);
        if (!favorite) throw new SunbirdNativeGifError("Ajoutez d’abord ce GIF à vos favoris Discord.");
        return favorite;
    }

    function manageFolders(accountId: string, current: IsCurrent, report: (message: string) => void,
        closeForDraft?: () => IsCurrent | undefined, picked?: PickedGif) {
        if (!openManagementPage) return runForAccount(accountId, current, valid => editFolder(accountId, valid), report);
        if (!isCloudAccountId(accountId)) return;
        const generation = accountGeneration;
        const bound = () => accountAvailable(accountId, generation)
            && resolveSunbirdCommandAccount(host.ui, { currentUserId: accountId }) === accountId && current();
        if (!bound()) return;
        if (pending) return report("Une modification de dossier est déjà en cours.");
        revokeManagement();
        const opening = managementView;
        const showPage = openManagementPage;

        function present(title: string, build: (actions: FolderActions) => FolderSection[]) {
            if (!bound()) return;
            revokeManagement();
            const displayed = managementView;
            const visible = () => displayed === managementView && bound();
            const guard = <T,>(action: (value: T) => void) => (value: T) => {
                if (!visible()) return;
                try { action(value); }
                catch { if (visible()) report("Impossible de gérer les dossiers GIF."); }
            };
            const button = (label: string, action: () => void): FolderButton => {
                const press = guard(action);
                return { label, onPress() { press(undefined); } };
            };
            try {
                const page = showPage({
                    title, sections: build({ visible, guard, button }),
                    ...(host.ui.supportsRevocablePageOnClose === true && { onClose() {
                        if (displayed === managementView) revokeManagement();
                    } })
                });
                if (visible()) managementPage = page;
                else page.revoke();
            } catch {
                if (visible()) report("Impossible d’afficher les dossiers GIF.");
            }
        }

        function editMembership(favorite: GifInput) {
            const id = favoriteFingerprint(favorite);
            const { folders } = load(accountId);
            const original = new Set(folders.filter(folder => folder.selected.includes(id)).map(folder => folder.id));
            const selected = new Set(original);
            const image = host.ui.supportsPageImages === true ? sunbirdGifPreview(favorite) : undefined;
            let query = "";

            async function review(changed: Folder[], visible: IsCurrent) {
                let saved = false;
                await runForAccount(accountId, visible, async valid => {
                    const changes = changed.map(folder => ({ folder, add: selected.has(folder.id) }));
                    const choice = await showSheet({
                        title: "Confirmer les changements de dossiers",
                        text: changes.map(({ folder, add }) => (add ? "Ajouter à " : "Retirer de ") + folder.name).join("\n")
                            + "\n\nLa sélection partagée sera mise à jour pour les dossiers synchronisés.",
                        options: ["Enregistrer les changements", "Annuler"]
                    });
                    if (choice !== 0 || !valid()) return;
                    const latest = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                    if (!latest || !valid()) return;
                    if (!confirmedNativeGifSelection([favorite], latest.gifs)) {
                        return "Ce favori Discord a changé. Rouvrez l’action pour vérifier sa sélection.";
                    }

                    const registry = load(accountId);
                    for (const { folder, add } of changes) {
                        const target = unchangedFolder(registry.folders, folder);
                        if (!target) return "Un dossier a changé. Rouvrez l’action pour vérifier sa sélection.";
                        if (add && target.selected.length >= maxSunbirdGifShareItems) return "Un dossier a atteint la limite de 1 000 GIF.";
                        target.selected = add ? [...target.selected, id] : target.selected.filter(item => item !== id);
                    }
                    save(accountId, registry);
                    saved = true;
                    return "Dossiers de ce GIF mis à jour.";
                }, report);
                if (saved && visible()) revokeManagement();
            }

            function show(offset = 0) {
                const needle = browseSearchKey(query);
                const matches = needle ? folders.filter(folder => browseSearchKey(folder.name).includes(needle)) : folders;
                const changed = folders.filter(folder => original.has(folder.id) !== selected.has(folder.id));
                present("Dossiers de ce GIF", ({ button, guard, visible }) => {
                    const sections: FolderSection[] = [{ type: "text", text: label(favorite) }];
                    if (image) sections.push(image);
                    if (folders.length) sections.push({
                        type: "text", text: `${selected.size} dossier${selected.size === 1 ? "" : "s"} sélectionné${selected.size === 1 ? "" : "s"}`
                    });
                    if (host.ui.supportsRevocablePageInput === true && folders.length > foldersPerPage) sections.push({
                        type: "input", label: "Rechercher un dossier", maxLength: maxBrowseSearchLength, initial: query,
                        onSubmit: guard(value => {
                            if (typeof value !== "string" || value.length > maxBrowseSearchLength || unsafeBrowseText.test(value)) {
                                return report("Saisissez une recherche sur une seule ligne.");
                            }
                            query = value.trim();
                            show();
                        })
                    });
                    if (!matches.length) sections.push({
                        type: "text", text: folders.length ? "Aucun dossier ne correspond à cette recherche." : "Créez un dossier pour y ranger ce GIF."
                    });
                    for (const folder of matches.slice(offset, offset + foldersPerPage)) sections.push({
                        type: "buttons",
                        buttons: [button((selected.has(folder.id) ? "Retirer de " : "Ajouter à ") + folder.name, () => {
                            if (selected.has(folder.id)) selected.delete(folder.id);
                            else selected.add(folder.id);
                            show(offset);
                        })]
                    });
                    sections.push({ type: "buttons", buttons: [
                        ...(offset ? [button("Page précédente", () => show(offset - foldersPerPage))] : []),
                        ...(offset + foldersPerPage < matches.length ? [button("Page suivante", () => show(offset + foldersPerPage))] : []),
                        ...(!folders.length ? [button("Gérer mes dossiers", () => render())] : []),
                        ...(changed.length ? [button("Vérifier mes changements", () => { void review(changed, visible); })] : []),
                        button("Annuler", revokeManagement)
                    ] });
                    return sections;
                });
            }

            show();
        }

        function browse(folder: Folder, visible: IsCurrent, back: () => void) {
            const draft = foregroundDraft(accountId);
            void runForAccount(accountId, visible, async valid => {
                const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                if (!snapshot || !valid()) return;
                if (!unchangedFolder(load(accountId).folders, folder)) return "Le dossier a changé. Rouvrez-le pour consulter ses GIF.";
                renderGifs(folder, favoritesInFolder(folder, snapshot.gifs), draft, back);
            }, report);
        }

        function renderGifs(folder: Folder, gifs: GifInput[], draft: DraftPlace | undefined, back: () => void, offset = 0, query = "") {
            present(folder.name, ({ button, guard }) => {
                const needle = browseSearchKey(query);
                const filtered = needle ? gifs.filter(gif => browseSearchKey(label(gif)).includes(needle)) : gifs;
                const sections: FolderSection[] = [{ type: "text", text: filtered.length
                    ? `${filtered.length} GIF ${needle ? filtered.length === 1 ? "trouvé" : "trouvés" : "dans vos favoris"}`
                    : needle ? "Aucun GIF ne correspond à cette recherche." : "Aucun GIF de ce dossier ne figure encore dans vos favoris Discord." }];
                const show = (next: number, search = query) => renderGifs(folder, gifs, draft, back, next, search);
                if (host.ui.supportsRevocablePageInput === true && gifs.length) sections.push({
                    type: "input", label: "Rechercher dans ce dossier", maxLength: maxBrowseSearchLength, initial: query,
                    onSubmit: guard(value => {
                        if (typeof value === "string" && value.length <= maxBrowseSearchLength && !unsafeBrowseText.test(value)) show(0, value.trim());
                    })
                });
                for (const [index, gif] of filtered.slice(offset, offset + gifsPerBrowsePage).entries()) sections.push({
                    type: "buttons", buttons: [button(`${offset + index + 1}. ${label(gif)}`, () => showGif(folder, gif, draft, () => show(offset)))]
                });
                sections.push({ type: "buttons", buttons: [
                    ...(offset ? [button("Page précédente", () => show(offset - gifsPerBrowsePage))] : []),
                    ...(offset + gifsPerBrowsePage < filtered.length ? [button("Page suivante", () => show(offset + gifsPerBrowsePage))] : []),
                    button("Retour au dossier", back)
                ] });
                return sections;
            });
        }

        function showGif(folder: Folder, gif: GifInput, draft: DraftPlace | undefined, back: () => void) {
            present(label(gif), ({ visible, button }) => {
                const image = host.ui.supportsPageImages === true ? sunbirdGifPreview(gif) : undefined;
                const sameDraft = () => draft !== undefined && foregroundDraft(accountId)?.channelId === draft.channelId;
                const buttons: FolderButton[] = [];
                function useGif(action: (gif: GifInput) => void | Promise<void>) {
                    void runForAccount(accountId, visible, async valid => {
                        const latest = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                        if (!latest || !valid()) return;
                        if (!unchangedFolder(load(accountId).folders, folder) || !confirmedNativeGifSelection([gif], latest.gifs)) {
                            return "Le dossier ou le favori a changé. Rouvrez ce dossier pour consulter ses GIF.";
                        }
                        await action(gif);
                    }, report);
                }
                if (insertComposer && draft && sameDraft()) buttons.push(button("Ajouter au brouillon", () => useGif(async item => {
                    if (!sameDraft()) return report("Le salon actif a changé. Rouvrez ce dossier depuis la conversation voulue.");
                    const parentStillClosed = closeForDraft ? closeForDraft() : current;
                    if (!parentStillClosed) return;
                    revokeManagement();
                    const insertion = managementView;
                    const stillInDraft = () => accountAvailable(accountId, generation) && sameDraft()
                        && managementView === insertion && parentStillClosed();
                    if (!stillInDraft()) return;
                    let inserted = false;
                    try { inserted = await insertComposer({ ...draft, text: item.url + " " }); } catch { }
                    if (!inserted && stillInDraft()) report("Impossible d’ajouter ce GIF au brouillon.");
                })));
                if (copy) buttons.push(button("Copier le lien", () => useGif(item => { copy(item.url); report("Lien du GIF copié."); })));
                buttons.push(button("Revenir aux GIF du dossier", back));
                return [image ?? { type: "text", text: "Aperçu indisponible pour ce GIF." }, { type: "buttons", buttons }];
            });
        }

        function editSelection(target: Folder | { name: string; }, visible: IsCurrent, back: () => void) {
            const folder = "id" in target ? target : undefined;
            void runForAccount(accountId, visible, async valid => {
                if (!folder) checkNewFolder(load(accountId), target.name);
                const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                if (!snapshot || !valid()) return;
                if (folder && !unchangedFolder(load(accountId).folders, folder)) return "Le dossier a changé. Rouvrez-le pour modifier la sélection.";

                const initial = folder?.selected ?? [];
                const original = new Set(initial);
                const selected = new Set(original);
                const items = snapshot.gifs.map(gif => {
                    const name = label(gif);
                    return { id: favoriteFingerprint(gif), name, search: browseSearchKey(name), gif };
                });
                const available = new Set(items.map(item => item.id));
                let query = "";
                let selectedOnly = false;
                let draftName = target.name;

                async function saveSelection(viewIsCurrent: IsCurrent) {
                    const added = items.filter(item => selected.has(item.id) && !original.has(item.id)).map(item => item.gif);
                    const removedAbsent = new Set(initial.filter(id => !available.has(id) && !selected.has(id)));
                    const name = draftName;
                    const saved = [...selected];
                    let updated: string | undefined;
                    await runForAccount(accountId, viewIsCurrent, async valid => {
                        if (added.length || removedAbsent.size) {
                            const latest = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                            if (!latest || !valid()) return;
                            const reappeared = removedAbsent.size && latest.gifs.some(gif => removedAbsent.has(favoriteFingerprint(gif)));
                            if (!confirmedNativeGifSelection(added, latest.gifs) || reappeared) {
                                return "Les favoris Discord ont changé. Rouvrez le dossier pour vérifier vos choix.";
                            }
                        }
                        if (!folder) {
                            updated = createFolder(accountId, name, saved);
                            return "Dossier créé.";
                        }
                        const registry = load(accountId);
                        const existing = unchangedFolder(registry.folders, folder);
                        if (!existing) return "Le dossier a changé. Rouvrez-le pour modifier la sélection.";
                        const duplicate = matchingFolder(registry.folders, name);
                        if (duplicate && duplicate !== existing) return "Un dossier porte déjà ce nom.";
                        existing.name = name;
                        existing.selected = saved;
                        save(accountId, registry);
                        updated = folder.id;
                        return name === folder.name ? "Sélection du dossier enregistrée." : "Dossier enregistré.";
                    }, report);
                    if (updated && viewIsCurrent()) {
                        if (folder) back();
                        else render(updated);
                    }
                }

                function toggle(id: string, offset: number) {
                    if (selected.has(id)) selected.delete(id);
                    else if (selected.size < maxSunbirdGifShareItems) selected.add(id);
                    else return report("Sélectionnez 1 000 GIF maximum dans ce dossier.");
                    show(offset);
                }

                function show(offset = 0) {
                    const needle = browseSearchKey(query);
                    const matches = items.filter(item => (!selectedOnly || selected.has(item.id)) && item.search.includes(needle));
                    const missing = [...selected].filter(id => !available.has(id));
                    const start = Math.min(offset, Math.max(0, Math.ceil(matches.length / gifsPerBrowsePage) - 1) * gifsPerBrowsePage);
                    const renamed = draftName !== target.name;
                    const changed = renamed || selected.size !== original.size || initial.some(id => !selected.has(id));
                    const saveLabel = !folder ? "Créer le dossier" : renamed ? "Enregistrer le dossier" : "Enregistrer la sélection";
                    const title = folder ? `Modifier la sélection · ${draftName}` : `Nouveau dossier · ${draftName}`;
                    present(title, ({ visible, button, guard }) => {
                        const sections: FolderSection[] = [
                            { type: "input", label: "Nom du dossier", maxLength: maxName, initial: draftName,
                                onSubmit: guard(value => {
                                    const name = folderName(value);
                                    if (!name) return report(invalidFolderName);
                                    if (name === draftName) return;
                                    draftName = name;
                                    show(start);
                                }) },
                            { type: "text", text: `${selected.size} GIF sélectionné${selected.size === 1 ? "" : "s"}` },
                            { type: "input", label: "Rechercher parmi mes favoris", maxLength: maxBrowseSearchLength, initial: query,
                                onSubmit: guard(value => {
                                    if (typeof value !== "string" || value.length > maxBrowseSearchLength || unsafeBrowseText.test(value)) {
                                        return report("Saisissez une recherche sur une seule ligne.");
                                    }
                                    query = value.trim();
                                    show();
                                }) },
                            { type: "buttons", buttons: [
                                button(selectedOnly ? "Afficher tous les favoris" : "Afficher seulement ma sélection", () => { selectedOnly = !selectedOnly; show(); }),
                                ...(missing.length ? [button(`Retirer les GIF absents · ${missing.length}`, () => {
                                    for (const id of missing) selected.delete(id);
                                    show(start);
                                })] : []),
                                ...(!folder || changed ? [button(saveLabel, () => { void saveSelection(visible); })] : []),
                                button("Annuler les modifications", back)
                            ] }
                        ];
                        if (!matches.length) sections.push({ type: "text", text: "Aucun favori ne correspond à cette sélection." });
                        for (const item of matches.slice(start, start + gifsPerBrowsePage)) {
                            const { gif, id, name } = item;
                            const action = selected.has(id) ? "Retirer" : "Sélectionner";
                            const image = host.ui.supportsPageImages === true ? sunbirdGifPreview(gif) : undefined;
                            const buttons = [button(`${action} ${name}`, () => toggle(id, start))];
                            if (image) buttons.push(button(`Aperçu ${name}`, () => present(name, ({ button }) => [
                                image,
                                { type: "buttons", buttons: [
                                    button(`${action} ce GIF`, () => toggle(id, start)), button("Retour à la sélection", () => show(start))
                                ] }
                            ])));
                            sections.push({ type: "buttons", buttons });
                        }
                        const navigation = [];
                        if (start) navigation.push(button("Page précédente", () => show(start - gifsPerBrowsePage)));
                        if (start + gifsPerBrowsePage < matches.length) navigation.push(button("Page suivante", () => show(start + gifsPerBrowsePage)));
                        if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
                        return sections;
                    });
                }

                show();
            }, report);
        }

        function startFolderDraft(offset: number) {
            const back = () => render(undefined, offset);
            present("Créer un dossier avec des GIF", ({ visible, guard, button }) => [
                { type: "input", label: "Nom du nouveau dossier", maxLength: maxName, initial: "", onSubmit: guard(input => {
                    const name = folderName(input);
                    if (!name) return report(invalidFolderName);
                    editSelection({ name }, visible, back);
                }) },
                { type: "buttons", buttons: [button("Annuler", back)] }
            ]);
        }

        function render(folderId?: string, offset = 0) {
            if (!bound()) return;
            const { folders } = load(accountId);
            const folder = folders.find(item => item.id === folderId);
            present(folder?.name ?? "Mes dossiers GIF", ({ visible, guard, button }) => {
                type Operation = (valid: IsCurrent) => string | undefined | Promise<string | undefined>;
                function apply(operation: Operation, openedFolder = folderId) {
                    let refresh = false;
                    void runForAccount(accountId, visible, async valid => {
                        const message = await operation(valid);
                        refresh = Boolean(message);
                        return message;
                    }, report).then(() => {
                        if (refresh && visible()) guard(() => render(openedFolder, offset))(undefined);
                    });
                }

                const sections: FolderSection[] = [];
                const canEnterName = host.ui.supportsRevocablePageInput === true;
                if (folder) {
                    const followed = host.ui.supportsRevocablePageOnClose === true ? follow?.teams(accountId, folder.id) : undefined;
                    sections.push({ type: "text", text: `${folder.selected.length} GIF dans ce dossier` });
                    if (canEnterName) sections.push({
                        type: "input", label: "Renommer le dossier", maxLength: maxName, initial: folder.name,
                        onSubmit: guard(name => apply(() => renameFolder(accountId, folder, name)))
                    });
                    sections.push({ type: "buttons", buttons: [
                        ...(folder.selected.length ? [button("Parcourir les GIF de ce dossier", () => browse(folder, visible, () => render(folder.id, offset)))] : []),
                        button("Modifier la sélection", () => {
                            if (canEnterName && host.ui.supportsRevocablePageOnClose === true) editSelection(folder, visible, () => render(folder.id, offset));
                            else apply(valid => editFolder(accountId, valid, folder));
                        }),
                        ...(offerFile && folder.selected.length ? [button("Exporter ce dossier GIF", () => {
                            void runForAccount(accountId, visible, valid => exportFolders(accountId, valid, folder), report);
                        })] : []),
                        ...(followed?.length ? [button("Arrêter le suivi local de ce dossier", () => apply(valid => detachFolder(accountId, folder, followed, valid)))] : []),
                        button("Supprimer le dossier", () => apply(valid => deleteFolder(accountId, valid, folder))),
                        button("Tous les dossiers", () => render(undefined, offset))
                    ] });
                } else {
                    const start = Math.min(offset, Math.max(0, Math.ceil(folders.length / foldersPerPage) - 1) * foldersPerPage);
                    if (canEnterName && folders.length < maxFolders) sections.push({
                        type: "input", label: "Créer un dossier GIF", maxLength: maxName,
                        onSubmit: guard(input => {
                            const name = folderName(input);
                            if (!name) return report(invalidFolderName);
                            apply(() => {
                                createFolder(accountId, name);
                                return "Dossier créé.";
                            });
                        })
                    });
                    if (!folders.length) sections.push({ type: "text", text: "Aucun dossier GIF sur cet appareil." });
                    for (const item of folders.slice(start, start + foldersPerPage)) sections.push({
                        type: "buttons", buttons: [button(`${item.name} · ${item.selected.length} GIF`, () => render(item.id, start))]
                    });
                    const actions: FolderButton[] = [];
                    if (canEnterName && host.ui.supportsRevocablePageOnClose === true && folders.length < maxFolders) {
                        actions.push(button("Créer un dossier avec des GIF", () => startFolderDraft(start)));
                    }
                    if (offerFile && folders.length) actions.push(button(exportAllTitle, () => {
                        void runForAccount(accountId, visible, valid => exportFolders(accountId, valid), report);
                    }));
                    if (chooseLocalFile) actions.push(button(restoreAllTitle, () => apply(valid => restoreFolders(accountId, valid))));
                    if (folders.length > 1 && folders.some(item => item.selected.length)) {
                        actions.push(button("Déplacer des GIF", () => apply(valid => moveBetweenFolders(accountId, valid))));
                    }
                    if (start) actions.push(button("Précédente", () => render(undefined, start - foldersPerPage)));
                    if (start + foldersPerPage < folders.length) actions.push(button("Suivante", () => render(undefined, start + foldersPerPage)));
                    if (actions.length) sections.push({ type: "buttons", buttons: actions });
                }
                return sections;
            });
        }

        return runForAccount(accountId, () => bound() && opening === managementView, async valid => {
            if (picked) {
                const favorite = await readPickedFavorite(picked, accountId, valid);
                if (favorite && valid()) editMembership(favorite);
            } else {
                render();
            }
            return undefined;
        }, report);
    }

    async function editPickedGif(picked: PickedGif, report: (text: string) => void) {
        if (!active) return;
        const generation = accountGeneration;
        try {
            const accountId = (await reader.me())?.id;
            if (!isCloudAccountId(accountId) || !accountAvailable(accountId, generation)) return;
            const current = () => accountAvailable(accountId, generation);
            if (openManagementPage && host.ui.supportsRevocablePageOnClose === true) {
                await manageFolders(accountId, current, report, undefined, picked);
                return;
            }
            await runForAccount(accountId, current, async valid => {
                const favorite = await readPickedFavorite(picked, accountId, valid);
                if (!favorite || !valid()) return;
                const folder = await chooseFolder(accountId, valid);
                if (!folder || !valid()) return;
                const id = favoriteFingerprint(favorite);
                const remove = folder.selected.includes(id);
                const choice = await showSheet({
                    title: folder.name,
                    text: (remove ? "Retirer ce GIF du dossier ?" : "Ajouter ce GIF au dossier ?")
                        + " Si ce dossier est synchronisé, la sélection partagée sera mise à jour.",
                    options: [remove ? "Retirer le GIF" : "Ajouter le GIF", "Annuler"]
                });
                if (choice !== 0 || !valid()) return;
                if (remove) {
                    if ((await reader.me())?.id !== accountId || !valid()) return;
                } else {
                    const latest = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
                    if (!latest || !valid()) return;
                    if (!latest.gifs.some(gif => gif.url === favorite.url)) return "Ce GIF a été retiré de vos favoris Discord.";
                }
                const registry = load(accountId);
                const current = unchangedFolder(registry.folders, folder);
                if (!current) return "Ce dossier a changé. Sélectionnez-le à nouveau pour ranger ce GIF.";
                if (remove) current.selected = current.selected.filter(item => item !== id);
                else {
                    if (current.selected.length >= maxSunbirdGifShareItems) return "Ce dossier a atteint la limite de 1 000 GIF.";
                    current.selected.push(id);
                }
                save(accountId, registry);
                return remove ? "GIF retiré du dossier." : "GIF ajouté au dossier.";
            }, report);
        } catch {
            if (active && accountGeneration === generation) report("Impossible de vérifier le compte Discord actif.");
        }
    }

    if (typeof host.ui.addGifAction === "function" && typeof host.ui.toast === "function") {
        const toast = host.ui.toast.bind(host.ui);
        const report = (message: string) => { try { toast(message); } catch { } };
        try {
            removeGifAction = host.ui.addGifAction({
                label: "Ranger dans un dossier GIF",
                onPress(picked) { void editPickedGif(picked, report); }
            });
        } catch { }
    }

    function command(name: string, description: string, options: readonly (NameOption | FileOption)[],
        run: (accountId: string, valid: IsCurrent, options: Record<string, unknown>) => string | undefined | Promise<string | undefined>) {
        host.commands?.register?.({
            name, description, options,
            async execute(_args, context) {
                const accountId = resolveSunbirdCommandAccount(host.ui, context);
                if (!isCloudAccountId(accountId)) return;
                await runForAccount(accountId, () => resolveSunbirdCommandAccount(host.ui, context) === accountId,
                    valid => run(accountId, valid, context.options ?? {}),
                    message => { try { context.reply(message); } catch { } });
            }
        });
    }

    command("midnightcord-dossier-creer", "Créer un dossier de favoris GIF sur cet appareil", [nameOption], (accountId, _valid, options) => {
        const name = folderName(options.nom);
        if (!name) return invalidFolderName;
        createFolder(accountId, name);
        return "Dossier créé. Ouvrez /midnightcord-dossier-modifier pour choisir ses favoris.";
    });

    command("midnightcord-dossier-importer", "Créer un dossier local à partir d’un export GifCollections", [
        { name: "fichier", description: "Export JSON GifCollections", type: "attachment", required: true },
        { ...nameOption, description: "Nouveau nom facultatif du dossier", required: false }
    ], (accountId, valid, options) => importFolder(accountId, valid, options.fichier, options.nom));

    command("midnightcord-dossier-modifier", "Sélectionner les favoris Discord à ranger dans un dossier", [],
        (accountId, valid) => editFolder(accountId, valid));
    command("midnightcord-dossier-deplacer", "Déplacer des favoris GIF entre deux dossiers locaux", [], moveBetweenFolders);
    command("midnightcord-dossier-renommer", "Renommer un dossier GIF sur cet appareil",
        [nameOption, { ...nameOption, name: "nouveau", description: "Nouveau nom du dossier GIF" }], (accountId, _valid, options) => {
            const name = folderName(options.nom);
            if (!folderName(options.nouveau)) return invalidFolderName;
            const folder = name && matchingFolder(load(accountId).folders, name);
            if (!folder) return "Dossier GIF introuvable.";
            return renameFolder(accountId, folder, options.nouveau);
        });
    command("midnightcord-dossier-supprimer", "Supprimer un dossier GIF sur cet appareil", [nameOption], async (accountId, valid, options) => {
        const name = folderName(options.nom);
        const folder = name && matchingFolder(load(accountId).folders, name);
        if (!folder) return "Dossier GIF introuvable.";
        return deleteFolder(accountId, valid, folder);
    });

    return {
        importLocal: chooseLocalFile && function (accountId: string, current: IsCurrent, report: (message: string) => void) {
            const stillSelected = () => resolveSunbirdCommandAccount(host.ui, { currentUserId: accountId }) === accountId && current();
            return runForAccount(accountId, stillSelected, async valid => {
                let bytes;
                try { bytes = await chooseLocalFile({ maxBytes: maxSunbirdGifFolderExportBytes }); }
                catch { return "Impossible d’ouvrir l’export GifCollections."; }
                if (bytes !== null) return importFolder(accountId, valid, bytes, undefined, true);
            }, report);
        },
        manageFolders,
        revokeManagement,
        restorePublished(accountId: string, current: IsCurrent, source: PublishedFolderSource, report: (message: string) => void) {
            if (!isCloudAccountId(accountId)) return;
            return runForAccount(accountId, current, valid => restorePublishedFolder(accountId, valid, source), report);
        },
        async chooseForSharing(accountId: string, valid: IsCurrent) {
            if (!valid() || (await reader.me())?.id !== accountId || !valid()) return;
            const folder = await chooseFolder(accountId, valid, true);
            if (!folder || !valid()) return;
            const snapshot = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
            if (!snapshot || !valid()) return;
            if (!unchangedFolder(load(accountId).folders, folder)) throw new SunbirdNativeGifError("Le dossier a changé. Sélectionnez-le à nouveau avant de publier.");
            const gifs = favoritesInFolder(folder, snapshot.gifs);
            if (!gifs.length) throw new SunbirdNativeGifError("Aucun GIF de ce dossier ne figure encore dans vos favoris partageables.");
            if (JSON.stringify(gifs).length > maxSunbirdGifSelectionLength) throw new SunbirdNativeGifError("Le dossier dépasse la taille maximale d’un partage Teams GIF.");
            return { name: folder.name, gifs, skipped: folder.selected.length - gifs.length };
        },
        async chooseForAutomaticSharing(accountId: string, valid: IsCurrent) {
            const generation = accountGeneration;
            const choosing = () => accountAvailable(accountId, generation) && valid();
            if (!isCloudAccountId(accountId) || !choosing() || (await reader.me())?.id !== accountId || !choosing()) return;
            const folder = await chooseFolder(accountId, choosing, true);
            if (!folder || !choosing()) return;
            const source = automaticSharingSource(accountId, folder.id, generation);
            if (!source) throw new SunbirdGifFolderRemovedError();
            return source;
        },
        resumeAutomaticSharing(accountId: string, id: string) {
            return automaticSharingSource(accountId, id, accountGeneration);
        }
    };
}
