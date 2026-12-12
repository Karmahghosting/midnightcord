/*
 * Midnightcord import of a single GifCollections folder for Teams GIF.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { GifInput } from "../../src/midnightcordplugins/gifTeams/types.js";
import { decodeSunbirdCloudText } from "./cloud-crypto.mjs";

export const maxSunbirdGifFolderExportBytes = 1_048_576;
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

export function readSunbirdGifFolderExport(file: unknown) {
    const bytes = file instanceof Uint8Array ? file : record(file)?.data;
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > maxSunbirdGifFolderExportBytes) {
        throw new SunbirdGifFolderImportError("invalid_export");
    }

    let data: unknown;
    try { data = JSON.parse(decodeSunbirdCloudText(bytes).replace(/^\uFEFF/, "")); }
    catch { throw new SunbirdGifFolderImportError("invalid_export"); }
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
