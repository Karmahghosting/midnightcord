/*
 * Account-scoped encrypted SecureBookmarks storage for Sunbird.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { gcm } from "@noble/ciphers/aes";
import { decodeSunbirdBase64Url, decodeSunbirdCloudText, encodeSunbirdBase64Url } from "./cloud-crypto.mjs";
import { isCloudAccountId } from "./cloud-remembered.mjs";

const minute = 60_000;
const durations = { forever: null, "30m": 30 * minute, "1h": 60 * minute, "2h": 120 * minute, "1d": 1_440 * minute, "1w": 10_080 * minute } as const;
const durationValues: readonly (number | null)[] = Object.values(durations);
const maxCount = 64;
const maxVaultBytes = 1024 * 1024;
const maxEnvelopeLength = Math.ceil((maxVaultBytes + 16) * 4 / 3) + 1_024;
const saltLength = 16;
const ivLength = 12;
const keyLength = 32;
const storagePrefix = "secureBookmarks.v1.";
const maxOperations = 4096;
const discordEpoch = 1_420_070_400_000;
const maxDate = 8_640_000_000_000_000;

export type SecureBookmarkDuration = keyof typeof durations;

export interface SecureBookmarkPayload {
    messageId: string;
    channelId: string;
    guildId?: string | null;
    authorId: string;
    authorName: string;
    channelName?: string;
    content: string;
    attachmentNames: readonly string[];
    embedCount: number;
    messageTimestamp?: number;
}

interface NormalizedBookmarkPayload extends SecureBookmarkPayload {
    channelName: string;
    messageTimestamp: number;
}

interface BookmarkRecord extends NormalizedBookmarkPayload {
    id: string;
    savedAt: number;
    expiresAt: number | null;
}

export interface VisibleSecureBookmark extends BookmarkRecord {
    link?: string;
}

interface StoreOptions {
    storage: { get(key: string): unknown; set(key: string, value: string): void; };
    randomBytes(length: number): Uint8Array;
    deriveKey(password: Uint8Array, salt: Uint8Array): Uint8Array | Promise<Uint8Array>;
    now?(): number;
}

type ErrorCode = "inactive" | "password" | "exists" | "missing" | "invalid" | "capacity" | "changed" | "storage" | "rng" | "crypto";

export class SecureBookmarksError extends Error {
    constructor(readonly code: ErrorCode) {
        super("SecureBookmarks : " + code);
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validDate(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maxDate;
}

function boundedText(value: unknown, length: number): value is string {
    return typeof value === "string" && value.length <= length;
}

function normalizePayload(value: unknown): NormalizedBookmarkPayload {
    if (!isRecord(value)) throw new SecureBookmarksError("invalid");
    const { messageId, channelId, authorId, authorName, channelName, content, attachmentNames, embedCount, messageTimestamp } = value;
    const guildId = Object.hasOwn(value, "guildId") ? value.guildId : undefined;
    if (!isCloudAccountId(messageId) || !isCloudAccountId(channelId) || !isCloudAccountId(authorId)
        || (guildId !== undefined && guildId !== null && !isCloudAccountId(guildId)) || !boundedText(authorName, 128)
        || (channelName !== undefined && !boundedText(channelName, 128))
        || !boundedText(content, 8192) || !Array.isArray(attachmentNames) || attachmentNames.length > 10
        || typeof embedCount !== "number" || !Number.isInteger(embedCount) || embedCount < 0 || embedCount > 10
        || (messageTimestamp !== undefined && !validDate(messageTimestamp))) throw new SecureBookmarksError("invalid");

    const names: string[] = [];
    for (const name of attachmentNames) {
        if (!boundedText(name, 256)) throw new SecureBookmarksError("invalid");
        names.push(name);
    }
    return {
        messageId, channelId, ...(guildId !== undefined && { guildId }), authorId, authorName, channelName: channelName ?? "",
        content, attachmentNames: names, embedCount,
        messageTimestamp: messageTimestamp ?? Number(BigInt(messageId) >> 22n) + discordEpoch
    };
}

function decodeBytes(value: unknown, size: number, exact = true) {
    if (typeof value !== "string" || value.length > Math.ceil(size * 4 / 3)) throw new SecureBookmarksError("invalid");
    try {
        const bytes = decodeSunbirdBase64Url(value);
        if (exact ? bytes.length === size : bytes.length > 16 && bytes.length <= size) return bytes;
    } catch { }
    throw new SecureBookmarksError("invalid");
}

function readEnvelope(text: unknown) {
    if (typeof text !== "string" || text.length > maxEnvelopeLength) throw new SecureBookmarksError("invalid");
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new SecureBookmarksError("invalid"); }
    if (!isRecord(value) || value.version !== 1 || JSON.stringify({
        version: 1, salt: value.salt, iv: value.iv, data: value.data
    }) !== text) throw new SecureBookmarksError("invalid");
    return {
        salt: decodeBytes(value.salt, saltLength), iv: decodeBytes(value.iv, ivLength),
        ciphertext: decodeBytes(value.data, maxVaultBytes + 16, false)
    };
}

function encodeText(text: string) {
    if (text.length > maxVaultBytes) throw new SecureBookmarksError("capacity");
    if (typeof TextEncoder === "function") return new TextEncoder().encode(text);

    // The exported JSON has at most one MiB of code units and no unpaired surrogates.
    const encoded = encodeURIComponent(text);
    const bytes = new Uint8Array(Math.min(encoded.length, maxVaultBytes));
    let offset = 0;
    for (let index = 0; index < encoded.length; index++) {
        if (offset >= bytes.length) {
            bytes.fill(0);
            throw new SecureBookmarksError("capacity");
        }
        if (encoded[index] === "%") {
            bytes[offset++] = Number.parseInt(encoded.slice(index + 1, index + 3), 16);
            index += 2;
        } else {
            bytes[offset++] = encoded.charCodeAt(index);
        }
    }
    return bytes.subarray(0, offset);
}

function readBookmarks(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): BookmarkRecord[] {
    let plaintext: Uint8Array;
    try { plaintext = gcm(key, iv, aad).decrypt(ciphertext); }
    catch { throw new SecureBookmarksError("password"); }

    try {
        let value: unknown;
        try { value = JSON.parse(decodeSunbirdCloudText(plaintext)); }
        catch { throw new SecureBookmarksError("invalid"); }
        if (!Array.isArray(value) || value.length > maxCount) throw new SecureBookmarksError("invalid");
        const ids = new Set<string>();
        return value.map(record => {
            if (!isRecord(record)) throw new SecureBookmarksError("invalid");
            const { id, savedAt, expiresAt } = record;
            if (typeof id !== "string" || ids.has(id) || !validDate(savedAt)
                || (expiresAt !== null && (!validDate(expiresAt) || !durationValues.includes(expiresAt - savedAt)))) {
                throw new SecureBookmarksError("invalid");
            }
            decodeBytes(id, 16);
            ids.add(id);
            return { id, savedAt, expiresAt, ...normalizePayload(record) };
        });
    } finally {
        plaintext.fill(0);
    }
}

function visible(record: BookmarkRecord): VisibleSecureBookmark {
    return {
        ...record, attachmentNames: [...record.attachmentNames],
        ...(record.guildId !== undefined && {
            link: `https://discord.com/channels/${record.guildId ?? "@me"}/${record.channelId}/${record.messageId}`
        })
    };
}

function requireActive(active: () => boolean) {
    try { if (active()) return; } catch { }
    throw new SecureBookmarksError("inactive");
}

export function createSecureBookmarksStore({ storage, randomBytes, deriveKey, now = Date.now }: StoreOptions) {
    function storageKey(accountId: string) {
        if (!isCloudAccountId(accountId)) throw new SecureBookmarksError("invalid");
        return storagePrefix + accountId;
    }

    function get(key: string) {
        try { return storage.get(key); }
        catch { throw new SecureBookmarksError("storage"); }
    }

    function random(length: number) {
        let bytes: Uint8Array;
        try { bytes = randomBytes(length); }
        catch { throw new SecureBookmarksError("rng"); }
        if (!(bytes instanceof Uint8Array) || bytes.length !== length || bytes.every(byte => byte === 0)) {
            throw new SecureBookmarksError("rng");
        }
        return bytes;
    }

    return {
        hasVault(accountId: string) {
            return get(storageKey(accountId)) !== undefined;
        },
        async unlock(
            accountId: string, password: Uint8Array, active: () => boolean, mode: "create" | "open",
            verifyOwner?: () => Promise<boolean>
        ) {
            requireActive(active);
            const slot = storageKey(accountId);
            if (!(password instanceof Uint8Array) || password.length < 1 || password.length > 1024
                || (mode !== "create" && mode !== "open")) throw new SecureBookmarksError("invalid");
            let stored = get(slot);
            if (stored === undefined && mode === "open") throw new SecureBookmarksError("missing");
            if (stored !== undefined && mode === "create") throw new SecureBookmarksError("exists");

            const envelope = stored === undefined ? undefined : readEnvelope(stored);
            const salt = envelope?.salt ?? Uint8Array.from(random(saltLength));
            const aad = Uint8Array.from("Midnightcord SecureBookmarks v1:" + accountId, character => character.charCodeAt(0));
            const passwordCopy = Uint8Array.from(password);
            let key: Uint8Array;
            try {
                const derived = await deriveKey(passwordCopy, Uint8Array.from(salt));
                try {
                    if (!(derived instanceof Uint8Array) || derived.length !== keyLength || derived.every(byte => byte === 0)) {
                        throw new SecureBookmarksError("crypto");
                    }
                    key = Uint8Array.from(derived);
                } finally {
                    if (derived instanceof Uint8Array) derived.fill(0);
                }
            } catch {
                throw new SecureBookmarksError("crypto");
            } finally {
                passwordCopy.fill(0);
            }

            let closed = false;
            let records: BookmarkRecord[] = [];
            const ivs = new Set<string>(envelope ? [encodeSunbirdBase64Url(envelope.iv)] : []);

            function close() {
                closed = true;
                key.fill(0);
                records = [];
                ivs.clear();
            }

            function requireCurrent() {
                try {
                    requireActive(() => !closed && active());
                    const latest = get(slot);
                    requireActive(() => !closed && active());
                    if (latest !== stored) throw new SecureBookmarksError("changed");
                } catch (error) {
                    close();
                    throw error;
                }
            }

            function persist(next: BookmarkRecord[], expected = stored) {
                requireCurrent();
                if (stored !== expected) throw new SecureBookmarksError("changed");
                if (next.length > maxCount) throw new SecureBookmarksError("capacity");
                if (ivs.size >= maxOperations) {
                    close();
                    throw new SecureBookmarksError("capacity");
                }
                const iv = Uint8Array.from(random(ivLength));
                const encodedIv = encodeSunbirdBase64Url(iv);
                if (ivs.has(encodedIv)) throw new SecureBookmarksError("rng");
                ivs.add(encodedIv);
                const plaintext = encodeText(JSON.stringify(next));
                let ciphertext: Uint8Array;
                try {
                    if (plaintext.length > maxVaultBytes) throw new SecureBookmarksError("capacity");
                    try { ciphertext = gcm(key, iv, aad).encrypt(plaintext); }
                    catch { throw new SecureBookmarksError("crypto"); }
                } finally {
                    plaintext.fill(0);
                }
                const updated = JSON.stringify({
                    version: 1, salt: encodeSunbirdBase64Url(salt), iv: encodedIv, data: encodeSunbirdBase64Url(ciphertext)
                });
                requireCurrent();
                if (stored !== expected) throw new SecureBookmarksError("changed");
                // Sunbird writes this storage atomically and rolls its in-memory setter back if persistence fails.
                try { storage.set(slot, updated); }
                catch { throw new SecureBookmarksError("storage"); }
                if (get(slot) !== updated) {
                    close();
                    throw new SecureBookmarksError("storage");
                }
                if (closed) throw new SecureBookmarksError("inactive");
                stored = updated;
                records = next;
                requireCurrent();
            }

            function currentTime() {
                const time = now();
                if (!validDate(time)) throw new SecureBookmarksError("invalid");
                return time;
            }

            function unexpired(time: number) {
                return records.filter(({ expiresAt }) => expiresAt === null || expiresAt > time);
            }

            try {
                if (verifyOwner && !await verifyOwner()) throw new SecureBookmarksError("inactive");
                requireCurrent();
                if (envelope) records = readBookmarks(key, envelope.iv, aad, envelope.ciphertext);
                else persist([]);
                requireCurrent();
            } catch (error) {
                close();
                throw error;
            }

            return {
                list() {
                    requireCurrent();
                    const expected = stored;
                    const current = unexpired(currentTime());
                    if (current.length !== records.length) persist(current, expected);
                    requireCurrent();
                    return current.map(visible);
                },
                add(payload: SecureBookmarkPayload, duration: SecureBookmarkDuration) {
                    requireCurrent();
                    const expected = stored;
                    if (!Object.hasOwn(durations, duration)) throw new SecureBookmarksError("invalid");
                    const savedAt = currentTime();
                    const lifetime = durations[duration];
                    const expiresAt = lifetime === null ? null : savedAt + lifetime;
                    if (expiresAt !== null && !validDate(expiresAt)) throw new SecureBookmarksError("invalid");
                    const data = normalizePayload(payload);
                    const existing = unexpired(savedAt);
                    if (existing.length >= maxCount) throw new SecureBookmarksError("capacity");
                    const id = encodeSunbirdBase64Url(random(16));
                    if (existing.some(record => record.id === id)) throw new SecureBookmarksError("rng");
                    const record = { id, savedAt, expiresAt, ...data };
                    persist([record, ...existing], expected);
                    return visible(record);
                },
                remove(id: string) {
                    requireCurrent();
                    const expected = stored;
                    const current = unexpired(currentTime());
                    const remaining = current.filter(record => record.id !== id);
                    if (remaining.length !== records.length) persist(remaining, expected);
                    requireCurrent();
                    return current.length !== remaining.length;
                },
                clear() {
                    requireCurrent();
                    if (records.length) persist([]);
                },
                close
            };
        }
    };
}
