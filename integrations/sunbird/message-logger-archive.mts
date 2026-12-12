/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logScopeArgs, type MessageLogScope } from "./message-log-cache-scope.mts";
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
    readonly scope: MessageLogScope;
    readonly savedAt: number;
    readonly expiresAt: number;
    readonly entries: readonly MessageLogEntry[];
}

type EraseMessageResult = { status: "erased"; snapshot?: MessageLogSnapshot; } | { status: "changed"; };

export const messageLogArchiveLifetimeMs = 24 * 60 * 60_000;
export const messageLogArchiveMaxBytes = 128 * 1024;
const prefix = "midnightcord.message-journal.v1:";
const maxEntries = 80;
const maxScopesPerAccount = 4;
const maxArchives = 12;
const maxText = 4_000;

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function time(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER - messageLogArchiveLifetimeMs;
}

function keyFor({ accountId, guildId, channelId }: MessageLogScope) {
    return `${prefix}${accountId}:${guildId}:${channelId}`;
}

function scopeFromKey(key: string) {
    if (!key.startsWith(prefix) || key.length > prefix.length + 62) return;
    const [accountId, guildId, channelId, extra] = key.slice(prefix.length).split(":");
    if (extra === undefined && isSnowflake(accountId) && isSnowflake(guildId) && isSnowflake(channelId)) {
        return { accountId, guildId, channelId };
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

function header(raw: Record<string, unknown>, expected: MessageLogScope) {
    const scope = record(raw.scope);
    if (raw.version !== 1 || scope?.accountId !== expected.accountId || scope.guildId !== expected.guildId
        || scope.channelId !== expected.channelId || !time(raw.savedAt) || raw.expiresAt !== raw.savedAt + messageLogArchiveLifetimeMs) return;
    return { version: 1 as const, scope: { ...expected }, savedAt: raw.savedAt, expiresAt: raw.expiresAt };
}

function projectEntry(raw: unknown, savedAt: number, sanitize: (value: string) => string): MessageLogEntry | undefined {
    const value = record(raw);
    if (!value || (value.kind !== "edit" && value.kind !== "delete") || !isSnowflake(value.messageId)
        || !time(value.timestamp) || value.timestamp > savedAt || typeof value.before !== "string" || value.before.length > maxText) return;
    const entry: MessageLogEntry = { kind: value.kind, messageId: value.messageId, timestamp: value.timestamp, before: sanitize(value.before) };
    if (isSnowflake(value.authorId)) entry.authorId = value.authorId;
    if (value.kind === "delete") return entry;
    if (typeof value.after === "string" && value.after.length <= maxText) return { ...entry, after: sanitize(value.after) };
}

function sameEntry(raw: unknown, displayed: MessageLogEntry) {
    const value = record(raw);
    return value?.kind === displayed.kind && value.messageId === displayed.messageId && value.timestamp === displayed.timestamp
        && value.authorId === displayed.authorId && value.before === displayed.before && value.after === displayed.after;
}

export function createMessageLogArchive(storage: MessageLogArchiveStorage, sanitize: (value: string) => string) {
    function prepare(scope: MessageLogScope, events: readonly unknown[], now: number): MessageLogSnapshot | undefined {
        if (!logScopeArgs(scope) || !time(now)) return;
        const { accountId, guildId, channelId } = scope;
        const entries: MessageLogEntry[] = [];
        const snapshot: MessageLogSnapshot = { version: 1, scope: { accountId, guildId, channelId }, savedAt: now,
            expiresAt: now + messageLogArchiveLifetimeMs, entries };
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

    function pruneExpired(accountId: string, now: number) {
        if (!isSnowflake(accountId) || !time(now)) return;
        for (const key of storage.keys()) {
            const scope = scopeFromKey(key);
            if (scope?.accountId !== accountId) continue;
            const raw = record(storage.get(key));
            const info = raw && header(raw, scope);
            if (info && now >= info.expiresAt) storage.delete(key);
        }
    }

    function save(candidate: MessageLogSnapshot, now: number): "saved" | "limit" | "invalid" {
        const snapshot = prepare(candidate.scope, candidate.entries, candidate.savedAt);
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

    function open(scope: MessageLogScope, now: number): MessageLogSnapshot | undefined {
        if (!logScopeArgs(scope) || !time(now)) return;
        pruneExpired(scope.accountId, now);
        const raw = record(storage.get(keyFor(scope)));
        const info = raw && header(raw, scope);
        if (!info || now < info.savedAt || !Array.isArray(raw?.entries) || raw.entries.length > maxEntries) return;
        const snapshot = prepare(scope, raw.entries, info.savedAt);
        if (snapshot && snapshot.entries.length === raw.entries.length) return snapshot;
    }

    function erase(scope: MessageLogScope) {
        if (!logScopeArgs(scope)) return false;
        const key = keyFor(scope);
        if (!storage.keys().includes(key)) return false;
        storage.delete(key);
        return true;
    }

    function eraseMessage(displayed: MessageLogSnapshot, messageId: string, now: number): EraseMessageResult {
        const { scope } = displayed;
        if (!logScopeArgs(scope) || !isSnowflake(messageId) || !time(now) || now < displayed.savedAt || now >= displayed.expiresAt) {
            return { status: "changed" };
        }
        const key = keyFor(scope);
        const raw = record(storage.get(key));
        const stored = raw && header(raw, scope);
        const entries: unknown[] | undefined = Array.isArray(raw?.entries) ? raw.entries : undefined;
        // Compare the physical record before sanitizing it: two different texts can share a redacted preview.
        if (!stored || stored.version !== displayed.version || stored.savedAt !== displayed.savedAt
            || stored.expiresAt !== displayed.expiresAt || entries?.length !== displayed.entries.length
            || !displayed.entries.every((entry, index) => sameEntry(entries[index], entry))) return { status: "changed" };
        const remaining = displayed.entries.filter(entry => entry.messageId !== messageId);
        if (remaining.length === displayed.entries.length) return { status: "changed" };
        if (!remaining.length) {
            storage.delete(key);
            return { status: "erased" };
        }
        const snapshot = { ...displayed, entries: remaining };
        storage.set(key, snapshot);
        return { status: "erased", snapshot };
    }

    return { prepare, save, open, erase, eraseMessage, pruneExpired };
}
