/* SPDX-License-Identifier: GPL-3.0-or-later */

import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import { logScopeArgs, nonVisibleLogMessageFlags, type MessageLogPlace } from "./message-log-cache-scope.mts";
import { isMessageLogArchiveLifetime, messageLogArchiveFormat, messageLogArchiveMaxBytes, type MessageLogSnapshot } from "./message-logger-archive.mts";
import { messageLoggerRedactedText, type MessageLogEntry } from "./message-logger-page.mts";
import { isSnowflake } from "./portable-settings.mjs";

export const messageLogImportMaxBytes = 2 * 1_024 * 1_024;
export type ImportedLogEntry = Pick<MessageLogEntry, "kind" | "timestamp" | "before" | "after">;

const maxEntries = 80;
const maxClassicRecords = 1_024;
const maxClassicVersions = 80;
const maxText = 4_000;
const maxSourceText = 8_000;
const archiveKeys = new Set(["kind", "messageId", "timestamp", "before", "after", "authorId", "ghostPing", "media", "attachments", "imported"]);
const classicRecordKeys = new Set(["message", "message_id", "channel_id", "status"]);
const timestampPattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/u;
const urlLike = /\b[a-z][a-z\d+.-]*:\S|\/\/\S|[\p{L}\p{M}\p{N}-][.\u3002\uff61][\p{L}\p{M}\p{N}-]{2}|\b(?:\d{1,3}\.){3}\d{1,3}\b|\[[a-f\d]*:[a-f\d:.]+\]/iu;

function record(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]) {
    return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function numericDate(value: unknown, now: number): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= now
        && Number.isFinite(new Date(value).getTime());
}

function classicDate(value: unknown, now: number) {
    if (typeof value !== "string" || value.length > 35) return;
    const match = timestampPattern.exec(value);
    if (!match) return;
    const day = new Date(match[1] + "T00:00:00Z");
    const timestamp = Date.parse(value);
    if (numericDate(timestamp, now) && Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === match[1]) return timestamp;
}

function safeImportedText(value: unknown, sanitize: (value: string) => string) {
    if (typeof value !== "string" || value.length > maxSourceText) return;
    const cleaned = value.replace(/\r\n?/gu, "\n")
        .replace(/[\p{Cc}\p{Bidi_Control}\p{Surrogate}]/gu, char => char === "\n" || char === "\t" ? char : "");
    const inspection = cleaned.normalize("NFKC").replace(/\p{Cf}/gu, "");
    if (inspection.includes("||") || urlLike.test(inspection)) return messageLoggerRedactedText;
    const text = sanitize(cleaned);
    return text.replace(/<[@#][!&]?[1-9]\d{16,19}>/gu, "[mention masquée]")
        .replace(/(?<!\d)[1-9]\d{16,19}(?!\d)/gu, "[identifiant masqué]");
}

function readArchive(value: Record<string, unknown>, scope: MessageLogPlace, now: number, sanitize: (text: string) => string): MessageLogSnapshot | undefined {
    const restored = value.restored === true;
    const keys = ["format", "version", "scope", "savedAt", "expiresAt", "entries"];
    if (restored) keys.push("restored");
    if (!exactKeys(value, keys) || value.format !== messageLogArchiveFormat || value.version !== 1) return;
    const savedScope = record(value.scope);
    if (!savedScope || !exactKeys(savedScope, ["accountId", "channelId", "guildId"])
        || savedScope.accountId !== scope.accountId || savedScope.channelId !== scope.channelId || savedScope.guildId !== scope.guildId
        || !numericDate(value.savedAt, now) || typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt)
        || !Number.isFinite(new Date(value.expiresAt).getTime())) return;
    const duration = value.expiresAt - value.savedAt;
    if (!isMessageLogArchiveLifetime(duration, restored) || !Array.isArray(value.entries)
        || value.entries.length < 1 || value.entries.length > maxEntries) return;
    const entries: MessageLogEntry[] = [];
    for (const raw of value.entries) {
        const entry = record(raw);
        if (!entry || !Object.keys(entry).every(key => archiveKeys.has(key))
            || !isSnowflake(entry.messageId) || !numericDate(entry.timestamp, value.savedAt)
            || (entry.kind !== "edit" && entry.kind !== "delete")
            || (entry.kind === "delete" && Object.hasOwn(entry, "after"))
            || (entry.imported !== undefined && entry.imported !== true)
            || typeof entry.before !== "string" || entry.before.length > maxText) return;
        const before = safeImportedText(entry.before, sanitize);
        if (before === undefined) return;
        const row = { messageId: entry.messageId, timestamp: entry.timestamp, before, imported: true as const };
        if (entry.kind === "delete") entries.push({ ...row, kind: "delete" });
        else {
            if (typeof entry.after !== "string" || entry.after.length > maxText) return;
            const after = safeImportedText(entry.after, sanitize);
            if (after === undefined) return;
            entries.push({ ...row, kind: "edit", after });
        }
    }
    return { version: 1, scope, savedAt: value.savedAt, expiresAt: value.expiresAt, entries, ...(restored && { restored: true }) };
}

function readClassicMessage(message: Record<string, unknown>, status: unknown, now: number, sanitize: (text: string) => string) {
    const created = classicDate(message.timestamp, now);
    const latestText = safeImportedText(message.content, sanitize);
    const flags = message.flags;
    if (created === undefined || latestText === undefined
        || (message.type !== undefined && message.type !== 0 && message.type !== 19)
        || (flags !== undefined && (typeof flags !== "number" || !Number.isInteger(flags)
            || flags < 0 || flags > 0xffffffff || (flags & nonVisibleLogMessageFlags) !== 0))
        || (message.deleted !== undefined && typeof message.deleted !== "boolean")) return;
    const deleted = message.deleted === true;
    if (status !== undefined && (deleted ? status !== "DELETED" && status !== "GHOST_PINGED" : status !== "EDITED")) return;
    const deletion = deleted ? classicDate(message.deletedTimestamp, now) : undefined;
    if (deleted ? deletion === undefined || deletion < created : message.deletedTimestamp != null) return;
    const history = message.editHistory ?? [];
    if (!Array.isArray(history) || history.length > maxClassicVersions || (!deleted && history.length === 0)) return;

    const versions: { timestamp: number; before: string; }[] = [];
    let last = created;
    for (const raw of history) {
        const edit = record(raw);
        const timestamp = classicDate(edit?.timestamp, now);
        const before = safeImportedText(edit?.content, sanitize);
        if (timestamp === undefined || timestamp < last || (deletion !== undefined && timestamp > deletion) || before === undefined) return;
        versions.push({ timestamp, before });
        last = timestamp;
    }

    const entries: ImportedLogEntry[] = versions.map(({ timestamp, before }, index) => ({
        kind: "edit", timestamp, before, after: versions[index + 1]?.before ?? latestText
    }));
    if (deletion !== undefined) entries.push({ kind: "delete", timestamp: deletion, before: latestText });
    return entries;
}

function readClassic(value: Record<string, unknown>, scope: MessageLogPlace, now: number, sanitize: (text: string) => string) {
    // Classic exports do not identify the account that captured these entries.
    if (scope.guildId === null || !exactKeys(value, ["messages"]) || !Array.isArray(value.messages) || value.messages.length > maxClassicRecords) return;
    let count = 0;
    const seen = new Set<string>();
    const entries: ImportedLogEntry[] = [];
    for (const item of value.messages) {
        const batch = Array.isArray(item) ? item : [item];
        count += batch.length;
        if (count > maxClassicRecords) return;
        for (const raw of batch) {
            const row = record(raw);
            const message = record(row?.message);
            if (!row || !message || !isSnowflake(message.channel_id)) return;
            if (row.channel_id !== undefined && row.channel_id !== message.channel_id) return;
            if (message.channel_id !== scope.channelId) continue;
            if (!Object.keys(row).every(key => classicRecordKeys.has(key))) return;
            const { guildId, guild_id } = message;
            // Older Classic records can omit the guild. The caller has already
            // verified that the exact channel belongs to the active guild.
            if (!isSnowflake(message.id) || (row.message_id !== undefined && row.message_id !== message.id)
                || (guildId != null && guildId !== scope.guildId)
                || (guild_id != null && guild_id !== scope.guildId) || seen.has(message.id)) return;
            seen.add(message.id);
            const rows = readClassicMessage(message, row.status, now, sanitize);
            if (!rows) return;
            entries.push(...rows);
            entries.sort((left, right) => right.timestamp - left.timestamp);
            if (entries.length > maxEntries) entries.length = maxEntries;
        }
    }
    if (entries.length) return entries;
}

export const messageLogRestoreMaxBytes = messageLogArchiveMaxBytes + 1_024;

export function parseMessageLoggerRestore(bytes: Uint8Array, accountId: string, now: number, sanitize: (value: string) => string) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > messageLogRestoreMaxBytes || !isSnowflake(accountId)) return;
    try {
        const value = record(JSON.parse(decodeSunbirdCloudText(bytes)));
        const scope = record(value?.scope);
        if (!value || scope?.accountId !== accountId || !isSnowflake(scope.channelId)
            || (scope.guildId !== null && !isSnowflake(scope.guildId))) return;
        const archive = readArchive(value, { accountId, channelId: scope.channelId, guildId: scope.guildId }, now, sanitize);
        if (archive && archive.expiresAt > now) return archive;
    } catch { }
}

export function parseMessageLoggerImport(bytes: Uint8Array, scope: MessageLogPlace, now: number, sanitize: (value: string) => string) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > messageLogImportMaxBytes
        || !logScopeArgs(scope, true)) return;
    try {
        const value = record(JSON.parse(decodeSunbirdCloudText(bytes)));
        if (!value) return;
        if (Object.hasOwn(value, "format")) {
            if (bytes.length > messageLogRestoreMaxBytes) return;
            return readArchive(value, scope, now, sanitize)?.entries.map(({ kind, timestamp, before, after }) => ({
                kind, timestamp, before, ...(after !== undefined && { after })
            }));
        }
        return readClassic(value, scope, now, sanitize);
    } catch { }
}
