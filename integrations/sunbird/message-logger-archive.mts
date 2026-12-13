/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logScopeArgs, type MessageLogPlace } from "./message-log-cache-scope.mts";
import { messageLogAttachments, messageLogMediaKinds, messageLogMediaMask } from "./message-logger-media.mts";
import type { MessageLogEntry } from "./message-logger-page.mts";
import { isSnowflake } from "./portable-settings.mjs";

export interface MessageLogArchiveStorage {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    keys(): string[];
}

export interface MessageLogSnapshot {
    readonly version: 1;
    readonly scope: MessageLogPlace;
    readonly savedAt: number;
    readonly expiresAt: number;
    readonly entries: readonly MessageLogEntry[];
    readonly restored?: true;
}

export type MessageLogEraseTarget = {
    snapshot: MessageLogSnapshot;
    messageIds: readonly string[];
};

type EraseMessagesResult = { status: "erased"; snapshot?: MessageLogSnapshot; } | { status: "changed"; };
type EraseBatchResult = { status: "erased" | "partial"; count: number; } | { status: "changed"; };

const hour = 60 * 60_000;
export const messageLogArchiveLifetimeMs = 24 * hour;
export const messageLogArchiveRetentions = [
    { label: "1 heure", milliseconds: hour },
    { label: "6 heures", milliseconds: 6 * hour },
    { label: "24 heures", milliseconds: messageLogArchiveLifetimeMs }
] as const;
export const messageLogArchiveMaxBytes = 128 * 1024;
const prefix = "midnightcord.message-journal.v1:";
const maxEntries = 80;
const maxScopesPerAccount = 4;
const maxArchives = 12;
const maxText = 4_000;
export const messageLogArchiveFormat = "midnightcord.sunbird.message-journal";
const exportMetadataBytes = byteLength(JSON.stringify({ format: messageLogArchiveFormat })) - 1;

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function time(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER - messageLogArchiveLifetimeMs;
}

function keyFor({ accountId, guildId, channelId }: MessageLogPlace) {
    return `${prefix}${accountId}:${guildId ?? "dm"}:${channelId}`;
}

function scopeFromKey(key: string) {
    if (!key.startsWith(prefix) || key.length > prefix.length + 62) return;
    const [accountId, guildId, channelId, extra] = key.slice(prefix.length).split(":");
    if (extra === undefined && isSnowflake(accountId) && (guildId === "dm" || isSnowflake(guildId)) && isSnowflake(channelId)) {
        return { accountId, guildId: guildId === "dm" ? null : guildId, channelId };
    }
}

function byteLength(text: string) {
    let bytes = 0;
    for (const character of text) {
        const code = character.codePointAt(0)!;
        bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    }
    return bytes;
}

function header(raw: Record<string, unknown>, expected: MessageLogPlace) {
    const scope = record(raw.scope);
    if (raw.version !== 1 || scope?.accountId !== expected.accountId || scope.guildId !== expected.guildId
        || scope.channelId !== expected.channelId || !time(raw.savedAt) || typeof raw.expiresAt !== "number") return;
    const { savedAt, expiresAt } = raw;
    if ((raw.restored !== undefined && raw.restored !== true) || !isMessageLogArchiveLifetime(expiresAt - savedAt, raw.restored === true)) return;
    return { version: 1 as const, scope: { ...expected }, savedAt, expiresAt, ...(raw.restored === true && { restored: true as const }) };
}

export function isMessageLogArchiveLifetime(value: number, restored = false) {
    if (restored) return Number.isSafeInteger(value) && value > 0 && value <= messageLogArchiveLifetimeMs;
    return messageLogArchiveRetentions.some(retention => retention.milliseconds === value);
}

function projectEntry(raw: unknown, savedAt: number, sanitize: (value: string) => string): MessageLogEntry | undefined {
    const value = record(raw);
    if (!value || (value.kind !== "edit" && value.kind !== "delete") || !isSnowflake(value.messageId)
        || !time(value.timestamp) || value.timestamp > savedAt || typeof value.before !== "string" || value.before.length > maxText) return;
    const entry: MessageLogEntry = { kind: value.kind, messageId: value.messageId, timestamp: value.timestamp, before: sanitize(value.before) };
    if (value.imported === true) entry.imported = true;
    else if (isSnowflake(value.authorId)) entry.authorId = value.authorId;
    const media = messageLogMediaMask(value.media);
    if (!entry.imported && media !== undefined) {
        entry.media = media;
        if ((media & messageLogMediaKinds.attachment) !== 0) {
            const attachments = messageLogAttachments(value.attachments);
            if (attachments) entry.attachments = attachments;
        }
    }
    if (value.kind === "delete") {
        if (!entry.imported && (value.ghostPing === "direct" || value.ghostPing === "general")) entry.ghostPing = value.ghostPing;
        return entry;
    }
    if (typeof value.after === "string" && value.after.length <= maxText) return { ...entry, after: sanitize(value.after) };
}

function sameFields(raw: unknown, expected: object): boolean {
    const value = record(raw);
    const fields = Object.entries(expected);
    return !!value && Object.keys(value).length === fields.length && fields.every(([key, field]) => {
        if (!Object.hasOwn(value, key)) return false;
        const actual = value[key];
        if (!Array.isArray(field)) return actual === field;
        return Array.isArray(actual) && actual.length === field.length
            && field.every((item, index) => sameFields(actual[index], item));
    });
}

function exportJsonBytes(text: string) {
    const length = byteLength(text);
    if (length > messageLogArchiveMaxBytes + exportMetadataBytes) return;
    if (typeof TextEncoder === "function") return new TextEncoder().encode(text);

    // QuickJS may not provide the Web text encoding APIs.
    const encoded = encodeURIComponent(text);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (let index = 0; index < encoded.length; index++) {
        if (encoded[index] === "%") {
            bytes[offset++] = Number.parseInt(encoded.slice(index + 1, index + 3), 16);
            index += 2;
        } else {
            bytes[offset++] = encoded.charCodeAt(index);
        }
    }
    return bytes;
}

export function createMessageLogArchive(storage: MessageLogArchiveStorage, sanitize: (value: string) => string) {
    function prepare(scope: MessageLogPlace, events: readonly unknown[], now: number, lifetime = messageLogArchiveLifetimeMs): MessageLogSnapshot | undefined {
        return project(scope, events, now, lifetime);
    }

    function project(scope: MessageLogPlace, events: readonly unknown[], now: number, lifetime: number, restored = false): MessageLogSnapshot | undefined {
        if (!logScopeArgs(scope, true) || !time(now) || !isMessageLogArchiveLifetime(lifetime, restored)) return;
        const { accountId, guildId, channelId } = scope;
        const entries: MessageLogEntry[] = [];
        const snapshot: MessageLogSnapshot = { version: 1, scope: { accountId, guildId, channelId }, savedAt: now,
            expiresAt: now + lifetime, entries, ...(restored && { restored: true }) };
        let bytes = byteLength(JSON.stringify(snapshot));
        for (const value of events.slice(0, maxEntries)) {
            const entry = projectEntry(value, now, sanitize);
            if (!entry) continue;
            bytes += byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
            if (bytes > messageLogArchiveMaxBytes) break;
            entries.push(entry);
        }
        if (entries.length) return snapshot;
    }

    function pruneExpiredCopy(key: string, scope: MessageLogPlace, now: number) {
        const raw = record(storage.get(key));
        const info = raw && header(raw, scope);
        if (info && now >= info.expiresAt) {
            storage.delete(key);
            return;
        }
        return raw;
    }

    function pruneExpired(accountId: string, now: number) {
        if (!isSnowflake(accountId) || !time(now)) return;
        for (const key of storage.keys()) {
            const scope = scopeFromKey(key);
            if (scope?.accountId === accountId) pruneExpiredCopy(key, scope, now);
        }
    }

    function save(candidate: MessageLogSnapshot, now: number): "saved" | "limit" | "invalid" {
        const snapshot = project(candidate.scope, candidate.entries, candidate.savedAt, candidate.expiresAt - candidate.savedAt, candidate.restored === true);
        if (!snapshot || snapshot.entries.length !== candidate.entries.length || candidate.version !== snapshot.version
            || candidate.expiresAt !== snapshot.expiresAt || !time(now) || now < snapshot.savedAt || now >= snapshot.expiresAt) return "invalid";
        pruneExpired(snapshot.scope.accountId, now);
        const key = keyFor(snapshot.scope);
        const keys = storage.keys();
        if (!keys.includes(key)) {
            const scopes = keys.flatMap(candidate => scopeFromKey(candidate) ?? []);
            if (scopes.length >= maxArchives || scopes.filter(scope => scope.accountId === snapshot.scope.accountId).length >= maxScopesPerAccount) return "limit";
        }
        storage.set(key, snapshot);
        return "saved";
    }

    function listScopes(accountId: string): MessageLogPlace[] | undefined {
        if (!isSnowflake(accountId)) return;
        const scopes = [...new Set(storage.keys())].flatMap(key => {
            const scope = scopeFromKey(key);
            return scope?.accountId === accountId ? [scope] : [];
        });
        if (scopes.length <= maxScopesPerAccount) return scopes;
    }

    function open(scope: MessageLogPlace, now: number, { pruneAccount = true } = {}): MessageLogSnapshot | undefined {
        if (!logScopeArgs(scope, true) || !time(now)) return;
        const key = keyFor(scope);
        if (!pruneAccount) return decode(pruneExpiredCopy(key, scope, now), scope, now);
        pruneExpired(scope.accountId, now);
        return decode(storage.get(key), scope, now);
    }

    function decode(value: unknown, scope: MessageLogPlace, now: number) {
        const raw = record(value);
        const info = raw && header(raw, scope);
        if (!info || now < info.savedAt || now >= info.expiresAt || !Array.isArray(raw?.entries) || raw.entries.length > maxEntries) return;
        const snapshot = project(scope, raw.entries, info.savedAt, info.expiresAt - info.savedAt, info.restored === true);
        if (snapshot && snapshot.entries.length === raw.entries.length) return snapshot;
    }

    function prepareRestore(incoming: MessageLogSnapshot, now: number) {
        const { scope } = incoming;
        if (!logScopeArgs(scope, true) || !time(now) || incoming.savedAt > now || incoming.expiresAt <= now
            || !isMessageLogArchiveLifetime(incoming.expiresAt - incoming.savedAt, incoming.restored === true)) return { status: "invalid" as const };
        const key = keyFor(scope);
        const stored = storage.get(key);
        const hasStored = storage.keys().includes(key);
        const previous = hasStored ? decode(stored, scope, now) : undefined;
        const raw = record(stored);
        const existingHeader = raw && header(raw, scope);
        if ((hasStored && !previous && (!existingHeader || existingHeader.expiresAt > now))
            || (previous && !matchesStored(previous, now))) return { status: "invalid" as const };
        const storedText = hasStored ? JSON.stringify(stored) : undefined;
        if (storedText && byteLength(storedText) > messageLogArchiveMaxBytes) return { status: "invalid" as const };

        const existing = previous?.entries ?? [];
        // Never overwrite an event already retained for the same message, action and time.
        const identity = (entry: MessageLogEntry) => `${entry.messageId}:${entry.kind}:${entry.timestamp}`;
        const seen = new Set(existing.map(identity));
        const additions: MessageLogEntry[] = [];
        for (const entry of incoming.entries) {
            const id = identity(entry);
            if (seen.has(id)) continue;
            seen.add(id);
            additions.push({ ...entry, imported: true });
        }
        if (!additions.length) return { status: "duplicate" as const };
        const entries = [...existing, ...additions].sort((a, b) => b.timestamp - a.timestamp);
        const savedAt = Math.max(previous?.savedAt ?? incoming.savedAt, incoming.savedAt);
        const expiresAt = Math.min(previous?.expiresAt ?? incoming.expiresAt, incoming.expiresAt);
        const snapshot = project(scope, entries, savedAt, expiresAt - savedAt, true);
        if (!snapshot || snapshot.entries.length !== entries.length) return { status: "limit" as const };

        return {
            status: "ready" as const,
            expiresAt,
            added: additions.length,
            save(time: number) {
                if (time >= expiresAt || hasStored !== storage.keys().includes(key)
                    || (hasStored && JSON.stringify(storage.get(key)) !== storedText)) return "changed";
                return save(snapshot, time);
            }
        };
    }

    function erase(scope: MessageLogPlace) {
        if (!logScopeArgs(scope, true)) return false;
        const key = keyFor(scope);
        if (!storage.keys().includes(key)) return false;
        storage.delete(key);
        return true;
    }

    function accountCopies(accountId: string) {
        const keys = [...new Set(storage.keys())].filter(key => scopeFromKey(key)?.accountId === accountId).sort();
        if (keys.length > maxArchives) return;
        const copies = new Map<string, string>();
        for (const key of keys) {
            const scope = scopeFromKey(key);
            const raw = record(storage.get(key));
            if (!scope || !raw || !header(raw, scope) || !Array.isArray(raw.entries) || raw.entries.length > maxEntries) continue;
            const serialized = JSON.stringify(raw);
            if (byteLength(serialized) > messageLogArchiveMaxBytes) return;
            copies.set(key, serialized);
        }
        return copies;
    }

    function prepareEraseAccount(accountId: string) {
        if (!isSnowflake(accountId)) return;
        const copies = accountCopies(accountId);
        if (!copies) return;
        let attempted = false;
        return {
            count: copies.size,
            erase(): EraseBatchResult {
                if (attempted) return { status: "changed" };
                attempted = true;
                const current = accountCopies(accountId);
                // Compare exact stored values before touching the first copy, including text
                // that could produce the same redacted preview in the journal.
                if (!current || current.size !== copies.size || [...copies].some(([key, value]) => current.get(key) !== value)) {
                    return { status: "changed" };
                }
                let count = 0;
                for (const key of copies.keys()) {
                    try {
                        storage.delete(key);
                        if (storage.keys().includes(key)) return { status: "partial", count };
                        count++;
                    } catch { return { status: "partial", count }; }
                }
                return { status: "erased", count };
            }
        };
    }

    function matchesStored(displayed: MessageLogSnapshot, now: number) {
        const { scope } = displayed;
        if (!logScopeArgs(scope, true) || !time(now) || now < displayed.savedAt || now >= displayed.expiresAt) return false;
        const raw = record(storage.get(keyFor(scope)));
        if (!raw || Object.keys(raw).length !== (displayed.restored ? 6 : 5) || !sameFields(raw.scope, scope)) return false;
        const stored = header(raw, scope);
        const entries: unknown[] | undefined = Array.isArray(raw.entries) ? raw.entries : undefined;
        // Compare the physical record before sanitizing it: two different texts can share a redacted preview.
        return !!stored && stored.version === displayed.version && stored.savedAt === displayed.savedAt
            && stored.expiresAt === displayed.expiresAt && stored.restored === displayed.restored && entries?.length === displayed.entries.length
            && displayed.entries.every((entry, index) => sameFields(entries[index], entry));
    }

    function exportSnapshot(displayed: MessageLogSnapshot, now: number, messageId?: string) {
        if ((messageId !== undefined && !isSnowflake(messageId)) || !matchesStored(displayed, now)) return;
        const entries = messageId === undefined ? displayed.entries : displayed.entries.filter(entry => entry.messageId === messageId);
        const projection = project(displayed.scope, entries, displayed.savedAt, displayed.expiresAt - displayed.savedAt, displayed.restored === true);
        if (!projection || projection.entries.length !== entries.length) return;
        return exportJsonBytes(JSON.stringify({ format: messageLogArchiveFormat, ...projection }));
    }

    function planMessageErase(displayed: MessageLogSnapshot, messageIds: readonly string[], now: number) {
        if (!messageIds.length || messageIds.length > maxEntries || !messageIds.every(isSnowflake) || !matchesStored(displayed, now)) {
            return;
        }
        const targets = new Set(messageIds);
        const present = new Set(displayed.entries.map(entry => entry.messageId));
        if ([...targets].some(id => !present.has(id))) return;
        const remaining = displayed.entries.filter(entry => !targets.has(entry.messageId));
        return { key: keyFor(displayed.scope), count: targets.size,
            snapshot: remaining.length ? { ...displayed, entries: remaining } : undefined };
    }

    function eraseMessages(displayed: MessageLogSnapshot, messageIds: readonly string[], now: number): EraseMessagesResult {
        const change = planMessageErase(displayed, messageIds, now);
        if (!change) return { status: "changed" };
        const { key, snapshot } = change;
        if (!snapshot) {
            storage.delete(key);
            return { status: "erased" };
        }
        storage.set(key, snapshot);
        return { status: "erased", snapshot };
    }

    function eraseSelection(expectedAccount: string, selection: readonly MessageLogEraseTarget[], now: number): EraseBatchResult {
        if (!isSnowflake(expectedAccount) || !selection.length || selection.length > maxScopesPerAccount) return { status: "changed" };
        const seen = new Set<string>();
        const plans = [];
        for (const { snapshot, messageIds } of selection) {
            if (snapshot.scope.accountId !== expectedAccount) return { status: "changed" };
            const change = planMessageErase(snapshot, messageIds, now);
            if (!change || seen.has(change.key)) return { status: "changed" };
            seen.add(change.key);
            plans.push({ before: snapshot, ...change });
        }

        // Check the whole selection before the first write. Storage has no cross-key transaction,
        // so stop and return the confirmed progress if an individual write fails.
        let count = 0;
        for (const { before, key, snapshot, count: messages } of plans) {
            try {
                if (!matchesStored(before, now)) return count ? { status: "partial", count } : { status: "changed" };
                if (snapshot) {
                    storage.set(key, snapshot);
                    if (!matchesStored(snapshot, now)) return { status: "partial", count };
                } else {
                    storage.delete(key);
                    if (storage.keys().includes(key)) return { status: "partial", count };
                }
                count += messages;
            } catch { return { status: "partial", count }; }
        }
        return { status: "erased", count };
    }

    function eraseMessage(displayed: MessageLogSnapshot, messageId: string, now: number) {
        return eraseMessages(displayed, [messageId], now);
    }

    return { prepare, save, open, listScopes, erase, prepareEraseAccount, prepareRestore, eraseMessage, eraseMessages,
        eraseSelection, matchesStored, pruneExpired, exportSnapshot };
}
