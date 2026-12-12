/*
 * Midnightcord port of LastSeen.
 * Copyright (c) 2024 contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    logCacheDocument, logCacheKey, logScopeArgs, messageLogCacheRetryMs, nonVisibleLogMessageFlags,
    sameLogScope, verifiedLogChannel, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Language = "en" | "fr";
type Place = { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
type Message = { id?: unknown; guild_id?: unknown; channel_id?: unknown; author?: { id?: unknown; bot?: unknown; }; };
type Profile = { userId?: string | null; currentUserId?: string | null; };
type Entry = { user: string; at: number; };
type Book = { account: string; entries: Map<string, number>; };
type Preferences = { enabled?: boolean; language?: Language; };

interface Host {
    settings: { define(schema: {
        lastSeenEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        lastSeenLanguage: { type: "select"; title: string; default: Language; options: { value: Language; label: string; }[]; };
        lastSeenClear: { type: "button"; title: string; onPress(): void; };
    }): { readonly lastSeenEnabled: boolean; readonly lastSeenLanguage: Language; }; };
    gateway?: { messageCreate?: unknown; };
    hook?(signal: unknown, handler: { after(message: Message, ok: boolean): void; }): void;
    stores?: MessageLogStores;
    storage?: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void; delete(key: string): void; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        addProfileSection?(section: { title: string; render(profile: Profile): string | null; }): () => void;
        toast?(text: string): void;
    };
}

const storagePrefix = "midnightcord.last-seen.v1:";
const lifetimeMs = 7 * 24 * 60 * 60 * 1000;
const writeIntervalMs = 60 * 1000;
const maxEntries = 128;
const maxPending = 8;
const visibleMessage = verifiedLogChannel + `, source AS (
    SELECT k, ${logCacheDocument} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), eligible AS (
    SELECT k FROM source WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?6
        AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
        AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?4)
        AND CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) = ?7 AND ?7 <> ?1
        AND COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') = 'false'
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
)
SELECT CASE WHEN source.k IS NULL THEN 'absent' ELSE 'verified' END AS result
FROM scope LEFT JOIN source ON 1 = 1 LEFT JOIN eligible ON eligible.k = source.k
WHERE source.k IS NULL OR eligible.k IS NOT NULL LIMIT 1`;

function usable(at: unknown, now: number): at is number {
    return typeof at === "number" && Number.isSafeInteger(at) && at <= now && at > now - lifetimeMs;
}

function readEntries(value: unknown, account: string, now: number) {
    const entries = new Map<string, number>();
    if (!Array.isArray(value) || value.length > maxEntries) return entries;
    for (const entry of value as Partial<Entry>[]) {
        if (isSnowflake(entry?.user) && entry.user !== account && usable(entry.at, now)
            && (entries.get(entry.user) ?? 0) < entry.at) entries.set(entry.user, entry.at);
    }
    return entries;
}

function formatSeen(at: number, current: number, language: Language) {
    const date = new Date(at);
    const now = new Date(current);
    const yesterday = new Date(current);
    yesterday.setDate(yesterday.getDate() - 1);
    const separator = language === "fr" ? " à " : " at ";
    const day = date.toDateString();
    const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(value => String(value).padStart(2, "0")).join(":");
    const dateText = day === now.toDateString() ? (language === "fr" ? "Aujourd’hui" : "Today")
        : day === yesterday.toDateString() ? (language === "fr" ? "Hier" : "Yesterday")
            : [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, "0")).join("-");
    const description = language === "fr" ? " (message dans un salon consulté)" : " (message in an open channel)";
    return dateText + separator + time + description;
}

export function registerLastSeen(host: Host, preferences: Preferences = {}, now = Date.now) {
    const { gateway, ui, stores, storage } = host;
    if (!gateway?.messageCreate || typeof host.hook !== "function" || typeof stores?.sql !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof storage.delete !== "function"
        || typeof ui.addProfileSection !== "function" || typeof ui.currentPlace !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const sql = stores.sql.bind(stores);
    const currentPlace = ui.currentPlace.bind(ui);
    const wait = host.sleep?.bind(host);
    const pending = new Map<string, symbol>();
    let active = true;
    let account: string | null | undefined;
    let book: Book | undefined;
    const settings = host.settings.define({
        lastSeenEnabled: { type: "switch", title: "Dernière activité visible sur les profils", default: preferences.enabled === true, onChange: reset },
        lastSeenLanguage: {
            type: "select", title: "Langue de la dernière activité", default: preferences.language === "fr" ? "fr" : "en",
            options: [{ value: "en", label: "English" }, { value: "fr", label: "Français" }]
        },
        lastSeenClear: { type: "button", title: "Effacer mes dernières activités observées", onPress: clear }
    });

    function place() {
        if (!active) return;
        try {
            const value = currentPlace();
            if (isSnowflake(value.currentUserId) && (account === undefined || account === value.currentUserId))
                return { ...value, currentUserId: value.currentUserId };
        } catch { }
    }

    function currentScope(): MessageLogScope | undefined {
        const selected = settings.lastSeenEnabled === true ? place() : undefined;
        if (selected && isSnowflake(selected.guildId) && isSnowflake(selected.channelId))
            return { accountId: selected.currentUserId, guildId: selected.guildId, channelId: selected.channelId };
    }

    function reset() {
        pending.clear();
        book = undefined;
    }

    function clear() {
        const selected = place();
        if (!selected || !storage) return;
        reset();
        try {
            storage.delete(storagePrefix + selected.currentUserId);
            ui.toast?.("Dernières activités effacées sur cet appareil.");
        } catch { ui.toast?.("Impossible d’effacer les dernières activités."); }
    }

    function entries(accountId: string, current: number) {
        if (book?.account === accountId) return book.entries;
        const loaded = readEntries(storage?.get(storagePrefix + accountId), accountId, current);
        book = { account: accountId, entries: loaded };
        return loaded;
    }

    async function record(scope: MessageLogScope, id: string, user: string, at: number, request: symbol) {
        const current = () => pending.get(user) === request && sameLogScope(scope, currentScope());
        const args = logScopeArgs(scope);
        if (!args) return;
        args.push(logCacheKey(scope.channelId, id), id, user);
        try {
            let rows = await sql<{ result?: unknown; }>(visibleMessage, ...args);
            if (!current()) return;
            if (wait && rows.length === 1 && rows[0].result === "absent") {
                await wait(messageLogCacheRetryMs);
                if (!current()) return;
                rows = await sql(visibleMessage, ...args);
            }
            if (!current() || rows.length !== 1 || rows[0].result !== "verified") return;
            const currentTime = now();
            if (!usable(at, currentTime)) return;
            const observed = new Map(entries(scope.accountId, currentTime));
            observed.set(user, at);
            const data = [...observed].filter(([, time]) => usable(time, currentTime))
                .sort((left, right) => right[1] - left[1]).slice(0, maxEntries);
            if (!current()) return;
            storage?.set(storagePrefix + scope.accountId, data.map(([user, at]) => ({ user, at })));
            book = { account: scope.accountId, entries: new Map(data) };
        } catch { } finally {
            if (pending.get(user) === request) pending.delete(user);
        }
    }

    const removeSection = ui.addProfileSection({
        title: "Dernière activité visible",
        render({ userId, currentUserId }) {
            const selected = settings.lastSeenEnabled === true ? place() : undefined;
            if (!selected || (currentUserId != null && currentUserId !== selected.currentUserId)
                || !isSnowflake(userId) || userId === selected.currentUserId) return null;
            const current = now();
            try {
                const at = entries(selected.currentUserId, current).get(userId);
                return usable(at, current) ? formatSeen(at, current, settings.lastSeenLanguage === "fr" ? "fr" : "en") : null;
            } catch { return null; }
        }
    });
    host.hook(gateway.messageCreate, {
        after(message, ok) {
            if (ok !== true || pending.size >= maxPending) return;
            const scope = currentScope();
            const user = message?.author?.id;
            if (!scope || !isSnowflake(message?.id) || !isSnowflake(user) || user === scope.accountId || message.author?.bot === true
                || message.guild_id !== scope.guildId || message.channel_id !== scope.channelId || pending.has(user)) return;
            const at = now();
            try {
                const old = entries(scope.accountId, at).get(user);
                if (old !== undefined && at - old < writeIntervalMs) return;
            } catch { return; }
            const request = Symbol();
            pending.set(user, request);
            void record(scope, message.id, user, at, request);
        }
    });
    host.onAccountSwitch(next => { account = next; reset(); });
    host.onUnload(() => { active = false; reset(); removeSection(); });

    return {
        title: "Dernière activité visible",
        description: "Affiche sur les profils l’heure d’un message récent vérifié dans un salon consulté.",
        buttons: [{ label: "Effacer mes dernières activités observées", onPress: clear }]
    };
}
