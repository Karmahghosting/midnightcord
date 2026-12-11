/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { CloudManifest, CloudManifestEntry } from "../../src/api/SettingsSync/types.js";
import { checksumSunbirdBytes, decodeSunbirdBase64Url } from "./cloud-crypto.mjs";

const origin = "https://api.midnightcord.fr";
const mediaType = "application/vnd.midnightcord.cloud+json";
const maxItemBytes = 2 * 1024 * 1024;
const maxMetadataLength = 4_096;
const minEnvelopeBytes = 1 + 12 + 16;
const payloadVersion = 1;
export const maxSunbirdCloudQuickCssBytes = 256 * 1024;
const maxQuickCssEnvelopeBytes = maxSunbirdCloudQuickCssBytes + minEnvelopeBytes;

type ItemKey = CloudManifestEntry["key"];

type HostFetch = (url: string, init: { method: "GET" | "PUT"; headers: Record<string, string>; body?: string; }) => Promise<{
    status: number;
    ok: boolean;
    text(): string;
}>;
type ChecksumBytes = (bytes: Uint8Array) => string | Promise<string>;

interface ItemUpload {
    data: string;
    checksum: string;
    ifMatch: string;
}

const errorMessages = {
    credential_required: "Connectez votre espace Cloud pour continuer.",
    credential_changed: "L’identité Cloud a changé. Relancez la demande.",
    invalid_request: "Les données de la demande Cloud sont invalides.",
    invalid_response: "Le Cloud a renvoyé une réponse invalide.",
    integrity: "Échec de la vérification des données Cloud chiffrées.",
    unauthorized: "Cette identité Cloud n’est plus autorisée.",
    not_found: "Aucune sauvegarde de réglages n’est disponible.",
    version_conflict: "La sauvegarde a changé. Actualisez-la avant de réessayer.",
    capacity: "La sauvegarde dépasse la taille ou le quota disponible.",
    rate_limited: "Trop de demandes Cloud. Réessayez dans un instant.",
    unavailable: "Le service Cloud est momentanément indisponible."
};

export class SunbirdCloudJsonError extends Error {
    constructor(public readonly code: keyof typeof errorMessages) {
        super(errorMessages[code]);
        this.name = "SunbirdCloudJsonError";
    }
}

function validChecksum(value: unknown): value is string {
    return typeof value === "string" && value.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
}

function validVersion(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseEntry(raw: unknown) {
    if (!raw || typeof raw !== "object") return null;
    const { key, version, checksum, size, updatedAt, etag } = raw as Record<string, unknown>;
    if ((key !== "settings" && key !== "quickCss") || !validVersion(version) || !validChecksum(checksum)
        || typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > maxItemBytes
        || typeof updatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(updatedAt) || !Number.isFinite(Date.parse(updatedAt))
        || etag !== `"${version}-${checksum}"`) return null;
    return { key, version, checksum, size, updatedAt, etag } satisfies CloudManifestEntry;
}

function uploadVersion(ifMatch: string) {
    if (ifMatch === "*") return 1;
    if (typeof ifMatch !== "string" || ifMatch.length > 62) return null;
    const match = /^"([1-9][0-9]*)-([A-Za-z0-9_-]{43})"$/.exec(ifMatch);
    if (!match || match[0] !== ifMatch || !validChecksum(match[2])) return null;
    const version = Number(match[1]) + 1;
    return validVersion(version) ? version : null;
}

function maxEncodedLength(maxBytes: number) {
    return Math.ceil(maxBytes * 4 / 3);
}

function decodeCiphertext(data: unknown, badEncoding: "invalid_request" | "invalid_response", maxBytes = maxItemBytes) {
    if (typeof data !== "string" || !data.length || data.length > maxEncodedLength(maxBytes))
        throw new SunbirdCloudJsonError(badEncoding);
    let ciphertext: Uint8Array;
    try { ciphertext = decodeSunbirdBase64Url(data); } catch { throw new SunbirdCloudJsonError(badEncoding); }
    if (ciphertext.byteLength > maxBytes) throw new SunbirdCloudJsonError(badEncoding);
    if (ciphertext.byteLength < minEnvelopeBytes || ciphertext[0] !== payloadVersion)
        throw new SunbirdCloudJsonError("integrity");
    return ciphertext;
}

export function createSunbirdCloudJsonClient(hostFetch: HostFetch, getCredential: () => string | null | undefined, checksumBytes: ChecksumBytes = checksumSunbirdBytes) {
    function currentCredential() {
        try {
            const value = getCredential();
            if (typeof value === "string" && value.length === 47 && /^mc1\.[A-Za-z0-9_-]{43}$/.test(value)) return value;
        } catch { }
    }

    function requireCredential() {
        const credential = currentCredential();
        if (!credential) throw new SunbirdCloudJsonError("credential_required");
        return credential;
    }

    function requireCurrent(credential: string) {
        if (currentCredential() !== credential) throw new SunbirdCloudJsonError("credential_changed");
    }

    async function verifyChecksum(credential: string, ciphertext: Uint8Array, checksum: string) {
        let actual: string;
        try { actual = await checksumBytes(ciphertext); } catch { throw new SunbirdCloudJsonError("integrity"); }
        requireCurrent(credential);
        if (actual !== checksum) throw new SunbirdCloudJsonError("integrity");
    }

    async function request(credential: string, path: "/v1/cloud/manifest" | `/v1/cloud/data/${ItemKey}`,
        maxLength: number, update?: ItemUpload) {
        requireCurrent(credential);
        const headers: Record<string, string> = { Accept: mediaType, Authorization: `Bearer ${credential}` };
        if (update) {
            headers["Content-Type"] = mediaType;
            headers["If-Match"] = update.ifMatch;
            headers["X-Midnightcord-Checksum"] = update.checksum;
        }

        let response: Awaited<ReturnType<HostFetch>>;
        try {
            response = await hostFetch(origin + path, { method: update ? "PUT" : "GET", headers, ...(update && { body: JSON.stringify({ data: update.data }) }) });
        } catch {
            requireCurrent(credential);
            throw new SunbirdCloudJsonError("unavailable");
        }
        requireCurrent(credential);
        if (response.status === 401 || response.status === 403) throw new SunbirdCloudJsonError("unauthorized");
        if (response.status === 404) throw new SunbirdCloudJsonError("not_found");
        if (response.status === 412) throw new SunbirdCloudJsonError("version_conflict");
        if (response.status === 413) throw new SunbirdCloudJsonError("capacity");
        if (response.status === 422) throw new SunbirdCloudJsonError("integrity");
        if (response.status === 429) throw new SunbirdCloudJsonError("rate_limited");
        const expectedStatus = update?.ifMatch === "*" ? 201 : 200;
        if (response.status !== expectedStatus || !response.ok) throw new SunbirdCloudJsonError("unavailable");

        try {
            const body = response.text();
            if (typeof body !== "string" || body.length > maxLength) throw Error();
            const value: unknown = JSON.parse(body);
            if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
            return value as Record<string, unknown>;
        } catch {
            throw new SunbirdCloudJsonError("invalid_response");
        }
    }

    async function readItem(key: ItemKey, expected: CloudManifestEntry | undefined, maxBytes: number) {
        const credential = requireCredential();
        const previous = expected === undefined ? null : parseEntry(expected);
        if (expected !== undefined && previous?.key !== key) throw new SunbirdCloudJsonError("invalid_request");
        if (previous && previous.size > maxBytes) throw new SunbirdCloudJsonError("capacity");

        const { data, entry: rawEntry } = await request(credential, `/v1/cloud/data/${key}`, maxEncodedLength(maxBytes) + 1_024);
        const entry = parseEntry(rawEntry);
        if (!entry || entry.key !== key || typeof data !== "string") throw new SunbirdCloudJsonError("invalid_response");
        if (previous && entry.etag !== previous.etag) throw new SunbirdCloudJsonError("version_conflict");
        if (entry.size > maxBytes) throw new SunbirdCloudJsonError("capacity");
        const ciphertext = decodeCiphertext(data, "invalid_response", maxBytes);
        if (ciphertext.byteLength !== entry.size || (previous && entry.size !== previous.size)) throw new SunbirdCloudJsonError("integrity");
        await verifyChecksum(credential, ciphertext, entry.checksum);
        return { entry, data, ciphertext };
    }

    async function putItem(key: ItemKey, upload: ItemUpload, maxBytes: number, isCurrent?: () => boolean) {
        if (isCurrent && !isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
        if (!upload || typeof upload !== "object") throw new SunbirdCloudJsonError("invalid_request");
        const credential = requireCredential();
        const { data, checksum, ifMatch } = upload;
        const version = uploadVersion(ifMatch);
        if (!version || !validChecksum(checksum)) {
            throw new SunbirdCloudJsonError("invalid_request");
        }
        const ciphertext = decodeCiphertext(data, "invalid_request", maxBytes);
        await verifyChecksum(credential, ciphertext, checksum);
        if (isCurrent && !isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
        const rawEntry = await request(credential, `/v1/cloud/data/${key}`, maxMetadataLength, { data, checksum, ifMatch });
        if (isCurrent && !isCurrent()) throw new SunbirdCloudJsonError("credential_changed");
        const entry = parseEntry(rawEntry);
        if (!entry || entry.key !== key || entry.version !== version || entry.checksum !== checksum || entry.size !== ciphertext.byteLength) {
            throw new SunbirdCloudJsonError("invalid_response");
        }
        return entry;
    }

    return {
        async getManifest(): Promise<CloudManifest> {
            const value = await request(requireCredential(), "/v1/cloud/manifest", maxMetadataLength);
            if (value.schema !== 1 || !Array.isArray(value.entries) || value.entries.length > 2) throw new SunbirdCloudJsonError("invalid_response");
            const entries: CloudManifestEntry[] = [];
            for (const raw of value.entries) {
                const entry = parseEntry(raw);
                if (!entry || entries.some(prior => prior.key === entry.key)) throw new SunbirdCloudJsonError("invalid_response");
                entries.push(entry);
            }
            return { schema: 1, entries };
        },
        async getSettings(expected?: CloudManifestEntry) {
            return readItem("settings", expected, maxItemBytes);
        },
        async getQuickCss(expected: CloudManifestEntry) {
            if (!expected) throw new SunbirdCloudJsonError("invalid_request");
            return readItem("quickCss", expected, maxQuickCssEnvelopeBytes);
        },
        async putSettings(upload: ItemUpload, isCurrent?: () => boolean) {
            return putItem("settings", upload, maxItemBytes, isCurrent);
        },
        async putQuickCss(upload: ItemUpload, isCurrent?: () => boolean) {
            return putItem("quickCss", upload, maxQuickCssEnvelopeBytes, isCurrent);
        }
    };
}
