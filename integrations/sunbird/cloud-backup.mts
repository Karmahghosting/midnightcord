/*
 * Midnightcord Sunbird settings migration
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as cloudCryptoModule from "../../src/api/SettingsSync/cloudCrypto.ts";
import * as migrationEngine from "../../src/midnightcordplugins/vencordMigration/engine.ts";
import * as preferencesModule from "./preferences.ts";
import type { SunbirdPreferenceOptions, SunbirdPreferences } from "./preferences.ts";

// Node's tsx loader exposes the existing .ts modules as CommonJS in this package.
const cloudCryptoCommonJs: Pick<typeof cloudCryptoModule,
    "checksumBytes" | "decryptCloudPayload" | "deriveCloudAuthorization" | "encryptCloudPayload" | "toCloudArrayBuffer"> | undefined =
    Reflect.get(cloudCryptoModule, "default");
const migrationCommonJs: Pick<typeof migrationEngine, "parseBackupObject"> | undefined = Reflect.get(migrationEngine, "default");
const preferencesCommonJs: Pick<typeof preferencesModule, "mergeSunbirdPreferences" | "readSunbirdPreferences" | "readSunbirdPreferencesFromObject"> | undefined =
    Reflect.get(preferencesModule, "default");
const { checksumBytes, decryptCloudPayload, deriveCloudAuthorization, encryptCloudPayload, toCloudArrayBuffer } = cloudCryptoCommonJs ?? cloudCryptoModule;
const { parseBackupObject } = migrationCommonJs ?? migrationEngine;
const { mergeSunbirdPreferences, readSunbirdPreferences, readSunbirdPreferencesFromObject } = preferencesCommonJs ?? preferencesModule;

const manifestUrl = "https://api.midnightcord.fr/v1/cloud/manifest";
const settingsUrl = "https://api.midnightcord.fr/v1/cloud/data/settings";
const quickCssUrl = "https://api.midnightcord.fr/v1/cloud/data/quickCss";
const maxManifestBytes = 16 * 1024;
const maxWriteResponseBytes = 4 * 1024;
const maxSettingsBytes = 2 * 1024 * 1024;
const ciphertextOverhead = 1 + 12 + 16; // Cloud payload version, AES-GCM IV and authentication tag.
const maxQuickCssBytes = 256 * 1024;
const requestTimeoutMs = 15_000;
const binaryType = "application/octet-stream";
const jsonType = "application/json";
const cancelledMessage = "L’enregistrement Cloud a été annulé.";
const unconfirmedWriteMessage = "Impossible de confirmer l’enregistrement Cloud.";

class CloudBackupError extends Error { }
class CloudBackupConflictError extends CloudBackupError { }

interface BackupEntry {
    version: number;
    checksum: string;
    size: number;
    etag: string;
}

type BackupItem = "settings" | "quickCss";

function manifestEntry(bytes: Uint8Array, item: BackupItem): BackupEntry {
    let manifest: { schema?: unknown; entries?: unknown; } | null;
    try {
        manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
        throw new CloudBackupError("Le manifeste Cloud est illisible.");
    }

    if (manifest?.schema !== 1 || !Array.isArray(manifest.entries)) {
        throw new CloudBackupError("Le manifeste Cloud est invalide.");
    }

    const entries: unknown[] = manifest.entries;
    const matches = entries.filter((entry): entry is Partial<Record<keyof BackupEntry, unknown>> =>
        entry !== null && typeof entry === "object" && "key" in entry && entry.key === item);
    if (!matches.length) {
        throw new CloudBackupConflictError(item === "settings"
            ? "Aucune sauvegarde de réglages Cloud n’est disponible pour cette clé."
            : "Aucune sauvegarde QuickCSS n’est disponible dans le Cloud pour cette clé.");
    }

    const entry = matches[0];
    const maxBytes = item === "settings" ? maxSettingsBytes : maxQuickCssBytes + ciphertextOverhead;
    if (matches.length !== 1 || typeof entry.version !== "number" || !Number.isSafeInteger(entry.version) || entry.version < 1
        || typeof entry.checksum !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(entry.checksum)
        || typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < ciphertextOverhead
        || entry.etag !== `"${entry.version}-${entry.checksum}"`) {
        throw new CloudBackupError("La référence de la sauvegarde Cloud est invalide.");
    }
    if (entry.size > maxBytes) {
        throw new CloudBackupError(item === "quickCss"
            ? "La sauvegarde QuickCSS dépasse la limite de 256 Kio de l’import Sunbird."
            : "La référence de la sauvegarde Cloud est invalide.");
    }

    return { version: entry.version, checksum: entry.checksum, size: entry.size, etag: entry.etag };
}

function requestSignal(cancellation?: AbortSignal) {
    const deadline = AbortSignal.timeout(requestTimeoutMs);
    return cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;
}

function checkCancellation(cancellation?: AbortSignal) {
    if (cancellation?.aborted) throw new CloudBackupError(cancelledMessage);
}

function discardCloudResponse(response?: Response) {
    if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => { });
}

function contentType(response: Response) {
    return response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
}

async function readCloudBytes(response: Response, limit: number, signal: AbortSignal) {
    const { body } = response;
    if (!body) throw new CloudBackupError("Le Cloud a renvoyé une réponse inattendue.");
    const declaredLength = response.headers.get("content-length");
    if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > limit)) {
        throw new CloudBackupError("La réponse Cloud dépasse la taille attendue.");
    }

    const bytes = new Uint8Array(limit);
    let length = 0;
    const reader = body.getReader();
    let complete = false;
    try {
        while (true) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            if (length + value.byteLength > limit) throw new CloudBackupError("La réponse Cloud dépasse la taille attendue.");
            bytes.set(value, length);
            length += value.byteLength;
        }
        signal.throwIfAborted();
        complete = true;
        return bytes.subarray(0, length);
    } finally {
        if (!complete) void reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}

async function getCloudBytes(fetchImpl: typeof fetch, url: typeof manifestUrl | typeof settingsUrl | typeof quickCssUrl,
    authorization: string, entry?: BackupEntry, cancellation?: AbortSignal) {
    const signal = requestSignal(cancellation);
    let response: Response | undefined;
    try {
        signal.throwIfAborted();
        const accept = entry ? binaryType : jsonType;
        response = await fetchImpl(url, {
            method: "GET",
            headers: {
                Accept: accept,
                Authorization: `Bearer ${authorization}`,
                "X-Midnightcord-Client": "sunbird-build-v1"
            },
            cache: "no-store",
            credentials: "omit",
            redirect: "error",
            signal
        });
        signal.throwIfAborted();

        if (response.status === 401 || response.status === 403) throw new CloudBackupError("Le Cloud a refusé la clé.");
        if (entry && response.status === 404) throw new CloudBackupConflictError("La sauvegarde Cloud a changé pendant la lecture. Réessaie.");
        if (response.status !== 200 || response.redirected || contentType(response) !== accept) {
            throw new CloudBackupError("Le Cloud a renvoyé une réponse inattendue.");
        }

        // The current Cloud API applies If-Match to writes only. Pin the GET using its response metadata.
        if (entry && (response.headers.get("etag") !== entry.etag
            || response.headers.get("x-midnightcord-version") !== String(entry.version)
            || response.headers.get("x-midnightcord-checksum") !== entry.checksum)) {
            throw new CloudBackupConflictError("La sauvegarde Cloud a changé pendant la lecture. Réessaie.");
        }

        return await readCloudBytes(response, entry?.size ?? maxManifestBytes, signal);
    } catch (error) {
        checkCancellation(cancellation);
        if (error instanceof CloudBackupError) throw error;
        throw new CloudBackupError(signal.aborted ? "Le Cloud n’a pas répondu à temps." : "Impossible de lire la sauvegarde Cloud.");
    } finally {
        discardCloudResponse(response);
    }
}

async function readCloudBackup(cloudKey: string, fetchImpl: typeof fetch,
    { item = "settings", expectedRevision, cancellation }: { item?: BackupItem; expectedRevision?: string; cancellation?: AbortSignal; } = {}) {
    checkCancellation(cancellation);
    let authorization;
    try {
        if (cloudKey.length > 256) throw new Error();
        authorization = await deriveCloudAuthorization(cloudKey);
    } catch {
        throw new CloudBackupError("La clé Cloud Midnightcord est invalide.");
    }

    const entry = manifestEntry(await getCloudBytes(fetchImpl, manifestUrl, authorization, undefined, cancellation), item);
    if (expectedRevision !== undefined && entry.etag !== expectedRevision) {
        throw new CloudBackupConflictError("La sauvegarde Cloud a changé depuis la dernière lecture.");
    }
    const bytes = await getCloudBytes(fetchImpl, item === "settings" ? settingsUrl : quickCssUrl, authorization, entry, cancellation);
    if (bytes.length !== entry.size || await checksumBytes(bytes) !== entry.checksum) {
        throw new CloudBackupError("L’intégrité de la sauvegarde Cloud n’a pas pu être vérifiée.");
    }

    try {
        const plaintext = await decryptCloudPayload(cloudKey, bytes);
        return { authorization, entry, plaintext };
    } catch {
        throw new CloudBackupError("La sauvegarde Cloud n’a pas pu être déchiffrée avec cette clé.");
    }
}

function preferencesFromBackup(plaintext: string, options?: SunbirdPreferenceOptions) {
    try {
        return readSunbirdPreferences(plaintext, options);
    } catch {
        throw new CloudBackupError("Les réglages de la sauvegarde Cloud sont invalides.");
    }
}

export async function readCloudBackupPreferences(cloudKey: string, fetchImpl: typeof fetch = fetch, options?: SunbirdPreferenceOptions) {
    const { plaintext } = await readCloudBackup(cloudKey, fetchImpl);
    return preferencesFromBackup(plaintext, options);
}

export async function readCloudQuickCss(cloudKey: string, fetchImpl: typeof fetch = fetch) {
    const { plaintext } = await readCloudBackup(cloudKey, fetchImpl, { item: "quickCss" });
    if (!plaintext.trim()) throw new CloudBackupError("La sauvegarde QuickCSS du Cloud est vide.");
    if (plaintext.includes("\0")) throw new CloudBackupError("La sauvegarde QuickCSS du Cloud est invalide.");
    return plaintext;
}

export async function readCloudBackupSnapshot(cloudKey: string, fetchImpl: typeof fetch = fetch) {
    const { entry, plaintext } = await readCloudBackup(cloudKey, fetchImpl);
    return { revision: entry.etag, plugins: preferencesFromBackup(plaintext, { preserveMissing: true }) };
}

async function putCloudSettings(fetchImpl: typeof fetch, authorization: string, entry: BackupEntry, bytes: Uint8Array, cancellation?: AbortSignal) {
    const checksum = await checksumBytes(bytes);
    const version = entry.version + 1;
    const revision = `"${version}-${checksum}"`;
    const body = toCloudArrayBuffer(bytes);
    const signal = requestSignal(cancellation);
    checkCancellation(cancellation);
    let response: Response | undefined;
    try {
        signal.throwIfAborted();
        response = await fetchImpl(settingsUrl, {
            method: "PUT",
            headers: {
                Accept: jsonType,
                Authorization: `Bearer ${authorization}`,
                "Content-Type": binaryType,
                "If-Match": entry.etag,
                "X-Midnightcord-Checksum": checksum,
                "X-Midnightcord-Client": "sunbird-build-v1"
            },
            body,
            cache: "no-store",
            credentials: "omit",
            redirect: "error",
            signal
        });
        signal.throwIfAborted();
        if (response.redirected) throw new CloudBackupError(unconfirmedWriteMessage);
        if (response.status === 412) return { conflict: true } as const;
        if (response.status === 401 || response.status === 403) throw new CloudBackupError("Le Cloud a refusé la clé.");
        if (response.status === 413) throw new CloudBackupError("L’enregistrement dépasse la capacité Cloud disponible.");
        if (response.status !== 200 || contentType(response) !== jsonType || response.headers.get("etag") !== revision) {
            throw new CloudBackupError(unconfirmedWriteMessage);
        }

        const data = await readCloudBytes(response, maxWriteResponseBytes, signal).catch(() => {
            throw new CloudBackupError(unconfirmedWriteMessage);
        });
        const result: Partial<BackupEntry & { key: string; }> | null = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
        if (result?.key !== "settings" || result.version !== version || result.checksum !== checksum
            || result.size !== bytes.length || result.etag !== revision) {
            throw new CloudBackupError(unconfirmedWriteMessage);
        }
        return { revision };
    } catch (error) {
        if (error instanceof CloudBackupError) throw error;
        throw new CloudBackupError(unconfirmedWriteMessage);
    } finally {
        discardCloudResponse(response);
    }
}

export async function writeCloudBackupPreferences(cloudKey: string, expectedRevision: string, preferencesPatch: SunbirdPreferences,
    fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<{ revision: string; } | { conflict: true; }> {
    checkCancellation(signal);
    if (typeof expectedRevision !== "string" || !/^"[1-9]\d{0,15}-[A-Za-z0-9_-]{43}"$/.test(expectedRevision)) {
        throw new CloudBackupError("La révision Cloud attendue est invalide.");
    }
    let patch: SunbirdPreferences;
    try {
        patch = readSunbirdPreferencesFromObject({ plugins: preferencesPatch }, { preserveMissing: true });
    } catch {
        throw new CloudBackupError("Les réglages à enregistrer sont invalides.");
    }

    let current: Awaited<ReturnType<typeof readCloudBackup>>;
    try {
        current = await readCloudBackup(cloudKey, fetchImpl, { expectedRevision, cancellation: signal });
    } catch (error) {
        if (error instanceof CloudBackupConflictError) return { conflict: true };
        throw error;
    }

    const { authorization, entry, plaintext } = current;
    let backup: unknown;
    let changed: number;
    try {
        backup = JSON.parse(plaintext.replace(/^\uFEFF/, ""));
        const { settings } = parseBackupObject(backup);
        changed = mergeSunbirdPreferences(settings.plugins, patch);
    } catch {
        throw new CloudBackupError("Les réglages de la sauvegarde Cloud sont invalides.");
    }

    checkCancellation(signal);
    if (!changed) return { revision: entry.etag };
    if (!Number.isSafeInteger(entry.version + 1)) throw new CloudBackupError("La révision Cloud attendue est invalide.");
    const bytes = await encryptCloudPayload(cloudKey, JSON.stringify(backup));
    if (bytes.length > maxSettingsBytes) throw new CloudBackupError("L’enregistrement dépasse la taille Cloud disponible.");
    return putCloudSettings(fetchImpl, authorization, entry, bytes, signal);
}
