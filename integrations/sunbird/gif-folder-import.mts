/*
 * Midnightcord import of a single GifCollections folder for Teams GIF.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { GifInput } from "../../src/midnightcordplugins/gifTeams/types.js";
import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";
import { isCloudAccountId } from "./cloud-remembered.mjs";

export const maxSunbirdGifFolderExportBytes = 1_048_576;
export const maxSunbirdGifFolderRestoreBytes = 8 * maxSunbirdGifFolderExportBytes;
export const maxSunbirdGifSelectionLength = 1_500_000;
const maxFolders = 100;
export const maxSunbirdGifShareItems = 1_000;
export const classicGifCollectionPrefix = "gc:";
export const classicGifItemPrefix = "gc-item:";
const maxUrlLength = 2_048;
const maxDimension = 16_384;
const blockedHosts = /(?:^|\.)(?:localhost|local|localdomain|internal|test|invalid|example|onion|lan|home\.arpa)$/;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const previewHosts = new Set(["media.tenor.com", "c.tenor.com", "giphy.com", "cdn.discordapp.com", "media.discordapp.net", "i.imgur.com", "gif.fxtwitter.com"]);
const discordAssetHost = /^(?:cdn|media|images-ext-\d+)\.discord(?:app)?\.(?:com|net)$/;
const discordSignatureKeys = new Set(["ex", "is", "hm", "signature", "token"]);

interface Folder {
    readonly index: number;
    readonly name: string;
    readonly count: number;
}

export interface SunbirdGifFolderSelection {
    name: string;
    gifs: GifInput[];
    skipped: number;
    duplicates: number;
}

const errors = {
    invalid_export: "Choisis un export JSON valide de GifCollections, de 1 Mio au maximum.",
    invalid_restore: "Choisis un export JSON valide de GifCollections ou de Midnightcord Classic.",
    missing_account_folders: "Cette sauvegarde Classic ne contient pas les dossiers GIF du compte Discord actif.",
    unknown_folder: "Ce dossier n’existe pas dans l’export.",
    folder_too_large: "Ce dossier dépasse la taille maximale d’un partage Teams GIF.",
    no_shareable_gifs: "Ce dossier ne contient aucun GIF partageable."
};

export class SunbirdGifFolderImportError extends Error {
    constructor(public readonly code: keyof typeof errors, public readonly skipped = 0) {
        super(errors[code]);
        this.name = "SunbirdGifFolderImportError";
    }
}

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown> : undefined;
}

function readFolderName(value: unknown) {
    if (typeof value !== "string" || value.length > 128) return;
    const name = value.trim().normalize("NFC");
    if (name && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/u.test(name)) return name;
}

function signedDiscordAttachment(host: string, path: string, query: string) {
    if (!discordAssetHost.test(host)) return false;
    if (/\/ephemeral-attachments(?:\/|$)/i.test(path)) return true;
    if (!/\/attachments(?:\/|$)/i.test(path)) return false;
    // Discord's external-media proxy can carry the upstream URL in its path.
    const embeddedQuery = host.startsWith("images-ext-") ? path.split("?").slice(1).join("?") : "";
    return (query + "&" + embeddedQuery).split(/[&;]/).some(parameter => {
        const key = decodeURIComponent(parameter.split("=", 1)[0]).toLowerCase();
        return discordSignatureKeys.has(key);
    });
}

// QuickJS need not expose URL, so accept only the HTTPS URL form the Teams
// client can read. Keep public link queries and never send Discord attachment
// signatures, private hostnames, userinfo, explicit ports, or fragments.
function publicMediaUrl(input: unknown) {
    if (typeof input !== "string" || !input || input.length > maxUrlLength) return;
    const value = input.split("#", 1)[0];
    if (/[^!-~]|[\\<>"`]/.test(value)) return;
    const match = /^https:\/\/([^/?]+)([^\s]*)$/i.exec(value);
    if (!match) return;
    const host = match[1].toLowerCase().replace(/\.$/, "");
    const labels = host.split(".");
    if (host.length > 253 || labels.length < 2 || !labels.every(label => dnsLabel.test(label))
        || !/^[a-z]/.test(labels[labels.length - 1]) || blockedHosts.test(host)) return;

    const tail = match[2];
    const queryStart = tail.indexOf("?");
    const query = queryStart < 0 ? "" : tail.slice(queryStart + 1);
    const encodedPath = (queryStart < 0 ? tail : tail.slice(0, queryStart)) || "/";
    if (!encodedPath.startsWith("/")) return;
    try {
        const path = decodeURIComponent(encodedPath);
        const decodedQuery = decodeURIComponent(query);
        if (/[\u0000-\u001f\u007f\\\p{Bidi_Control}]/u.test(path + decodedQuery)
            || path.split("/").some(segment => segment === "." || segment === "..")
            || signedDiscordAttachment(host, path, query)) return;
        const url = "https://" + host + encodedPath + (queryStart < 0 ? "" : "?" + query);
        if (url.length <= maxUrlLength) return { url, host, path };
    } catch { }
}

function allowedPreview(link: ReturnType<typeof publicMediaUrl>) {
    return link && (previewHosts.has(link.host) || link.host.endsWith(".giphy.com")) ? link : undefined;
}

function formatFromPath(path: string) {
    if (/\.(?:gif|webp|avif|png|jpe?g)$/i.test(path)) return 1;
    if (/\.(?:mp4|webm)$/i.test(path)) return 2;
}

function dimension(value: unknown) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= maxDimension
        ? Math.round(value) : 0;
}

export type SunbirdGifPreview = { type: "image"; url: string; width: number; height: number; };

export function sunbirdGifPreview(gif: GifInput, maxWidth = 320, maxHeight = 240): SunbirdGifPreview | undefined {
    const source = allowedPreview(publicMediaUrl(gif.src));
    const direct = allowedPreview(publicMediaUrl(gif.url));
    const image = [source, direct].find(link => link && formatFromPath(link.path) === 1);
    if (!image) return;
    const width = dimension(gif.width) || 320;
    const height = dimension(gif.height) || 180;
    if (width * height > 8_000_000) return;
    const scale = Math.min(1, maxWidth / width, maxHeight / height);
    return {
        type: "image", url: image.url,
        width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale))
    };
}

function readGif(value: unknown): GifInput | undefined {
    const item = record(value);
    if (!item) return;
    const direct = publicMediaUrl(item.url);
    if (!direct) return;

    const directFormat = formatFromPath(direct.path);
    const source = allowedPreview(publicMediaUrl(item.src)) ?? (directFormat && allowedPreview(direct));
    const format = (source && formatFromPath(source.path)) ?? directFormat ?? (item.format === 2 ? 2 : 1);
    return {
        url: direct.url,
        src: source?.url ?? "",
        width: dimension(item.width),
        height: dimension(item.height),
        format
    };
}

export function normalizeSunbirdGifRows(rows: readonly unknown[]) {
    const gifs: GifInput[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    let duplicates = 0;
    for (const row of rows) {
        const gif = readGif(row);
        if (!gif) skipped++;
        else if (seen.has(gif.url)) duplicates++;
        else {
            seen.add(gif.url);
            gifs.push(gif);
        }
    }
    return { gifs, skipped, duplicates };
}

function readFolderExport(file: unknown, maxBytes: number, error: "invalid_export" | "invalid_restore") {
    const bytes = file instanceof Uint8Array ? file : record(file)?.data;
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > maxBytes) {
        throw new SunbirdGifFolderImportError(error);
    }
    try { return { data: JSON.parse(decodeSunbirdCloudText(bytes).replace(/^\uFEFF/, "")) as unknown, size: bytes.byteLength }; }
    catch { throw new SunbirdGifFolderImportError(error); }
}

function readGifCollections(data: unknown) {
    const collections = record(data)?.collections;
    if (!Array.isArray(collections) || collections.length > maxFolders) throw new SunbirdGifFolderImportError("invalid_export");
    const folderRecords = collections.map((item, index) => {
        const folder = record(item);
        const name = readFolderName(folder?.name);
        if (!folder || folder.type !== "Category" || !name || !Array.isArray(folder.gifs)) {
            throw new SunbirdGifFolderImportError("invalid_export");
        }
        return { index, name, gifRows: folder.gifs as unknown[] };
    });
    const folders: readonly Folder[] = Object.freeze(folderRecords.map(({ index, name, gifRows }) =>
        Object.freeze({ index, name, count: gifRows.length })));

    function readFolder(index: number): SunbirdGifFolderSelection {
        const selected = Number.isSafeInteger(index) && index >= 0 ? folderRecords[index] : undefined;
        if (!selected) throw new SunbirdGifFolderImportError("unknown_folder");
        if (selected.gifRows.length > maxSunbirdGifShareItems) throw new SunbirdGifFolderImportError("folder_too_large");
        const { gifs, skipped, duplicates } = normalizeSunbirdGifRows(selected.gifRows);
        if (JSON.stringify(gifs).length > maxSunbirdGifSelectionLength) throw new SunbirdGifFolderImportError("folder_too_large", skipped);
        return { name: selected.name, gifs, skipped, duplicates };
    }

    return {
        folders,
        selectFolder(index: number) {
            const selected = readFolder(index);
            if (!selected.gifs.length) throw new SunbirdGifFolderImportError("no_shareable_gifs", selected.skipped);
            return selected;
        },
        readFolders() {
            return folders.map(({ index }) => readFolder(index));
        }
    };
}

export function readSunbirdGifFolderExport(file: unknown) {
    return readGifCollections(readFolderExport(file, maxSunbirdGifFolderExportBytes, "invalid_export").data);
}

export function readSunbirdGifFolderRestore(file: unknown, accountId: string) {
    if (!isCloudAccountId(accountId)) throw new SunbirdGifFolderImportError("missing_account_folders");
    const { data, size } = readFolderExport(file, maxSunbirdGifFolderRestoreBytes, "invalid_restore");
    const envelope = record(data);
    if (!envelope || !Object.hasOwn(envelope, "dataStore")) {
        if (size > maxSunbirdGifFolderExportBytes) throw new SunbirdGifFolderImportError("invalid_export");
        return { classic: false, folders: readGifCollections(data).readFolders() };
    }

    const invalid = () => new SunbirdGifFolderImportError("invalid_restore");
    if (Object.hasOwn(envelope, "collections") || !Array.isArray(envelope.dataStore)) throw invalid();
    const key = "midnightcord-gif-folders-v1:" + accountId;
    const matches = envelope.dataStore.filter(entry => Array.isArray(entry) && entry[0] === key);
    if (!matches.length) throw new SunbirdGifFolderImportError("missing_account_folders");
    if (matches.length !== 1 || matches[0].length !== 2) throw invalid();
    const store = record(matches[0][1]);
    if (!store || !Object.hasOwn(store, "version") || store.version !== 1 || !Object.hasOwn(store, "folders")
        || !Array.isArray(store.folders) || store.folders.length > maxFolders) throw invalid();

    const ids = new Set<string>();
    const folders = store.folders.map((value): SunbirdGifFolderSelection => {
        const row = record(value);
        if (!row || !Object.hasOwn(row, "id") || !Object.hasOwn(row, "name") || !Object.hasOwn(row, "urls")) throw invalid();
        const { id, urls } = row;
        const name = readFolderName(row.name);
        if (typeof id !== "string" || !/^[\w-]{1,128}(?![\s\S])/.test(id) || ids.has(id) || !name
            || !Array.isArray(urls) || urls.length > maxSunbirdGifShareItems || !urls.every(url => typeof url === "string")) throw invalid();
        ids.add(id);
        return { name, ...normalizeSunbirdGifRows(urls.map(url => ({ url }))) };
    });
    return { classic: true, folders };
}
