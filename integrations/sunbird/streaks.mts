/*
 * Midnightcord port of the Streaks display for verified private conversations.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, nonVisibleLogMessageFlags, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & {
    messageId: string;
    message?: { id: string; channel_id: string; guild_id?: string | null; type?: number; flags?: number; author?: { id: string; }; };
};
type Scope = { accountId: string; channelId: string; };
type Change = { channel_id?: unknown; guild_id?: unknown; author?: { id?: unknown; }; };
type Section = { text: string; };
type Remover = (() => void) & { update?(messageId?: string): void; };
type Display = { peerId: string; peerMessages: ReadonlySet<string>; text?: string; };
type Lookup = { scope: Scope; day: number; result: Promise<Display | undefined>; display?: Display; };

interface Host {
    settings: { define(schema: { streaksEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly streaksEnabled: boolean; }; };
    stores?: MessageLogStores;
    ui?: {
        currentPlace?(): Place;
        supportsMessageAccessoryHeader?: true;
        addMessageAccessory?(options: { placement: "header"; render(context: Context): Promise<Section | undefined>; }): Remover;
    };
    gateway?: { messageCreate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (change: Change) => void): void;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const epoch = 1_420_070_400_000;
const dayMs = 86_400_000;
const dayLimit = 100;
const rowLimit = 256;
const ineligibleFlags = nonVisibleLogMessageFlags | (1 << 13);

const twoWayMessagesSql = `
WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), channel AS (
    SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2
), scope AS (
    SELECT JSON_EXTRACT(channel.doc, '$.recipients[0].id') AS peer FROM owner CROSS JOIN channel
    WHERE CAST(JSON_EXTRACT(owner.doc, '$.id') AS TEXT) = ?1
        AND CAST(JSON_EXTRACT(channel.doc, '$.id') AS TEXT) = ?3
        AND JSON_TYPE(channel.doc, '$.type') = 'integer' AND JSON_EXTRACT(channel.doc, '$.type') = 1
        AND COALESCE(JSON_TYPE(channel.doc, '$.guild_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.nsfw'), 'false') = 'false'
        AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & 131072) = 0))
        AND JSON_TYPE(channel.doc, '$.recipients') = 'array'
        AND JSON_ARRAY_LENGTH(channel.doc, '$.recipients') = 1
        AND JSON_TYPE(channel.doc, '$.recipients[0].id') = 'text'
        AND JSON_EXTRACT(channel.doc, '$.recipients[0].id') <> ?1
        AND COALESCE(JSON_TYPE(channel.doc, '$.recipients[0].bot'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(channel.doc, '$.recipients[0].system'), 'false') = 'false'
), recent AS MATERIALIZED (
    SELECT k, ${logCacheDocument} AS doc FROM messages
    WHERE k >= ?4 AND k < ?5 AND EXISTS (SELECT 1 FROM scope)
    ORDER BY k DESC LIMIT ${rowLimit}
), candidates AS (
    SELECT k, doc, CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) AS id, JSON_EXTRACT(doc, '$.author.id') AS author
    FROM recent
)
SELECT id, CASE WHEN author = ?1 THEN 1 ELSE 2 END AS side, peer FROM candidates CROSS JOIN scope
WHERE LENGTH(CAST(id AS BLOB)) BETWEEN 17 AND 20 AND INSTR(CAST(id AS BLOB), X'00') = 0
    AND id NOT GLOB '*[^0-9]*' AND SUBSTR(id, 1, 1) <> '0'
    AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
    AND k = ?6 || ':' || SUBSTR('00000000000000000000' || id, -20)
    AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
    AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
    AND author IN (?1, peer)
    AND COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${ineligibleFlags}) = 0))`;

function prepareRange(scope: Scope, now: number) {
    if (!Number.isSafeInteger(now) || now < epoch || now - epoch >= 2 ** 42 - 1) return;
    const day = Math.floor(now / dayMs);
    const start = BigInt(Math.max(0, (day - dayLimit) * dayMs - epoch)) << 22n;
    const end = BigInt(now + 1 - epoch) << 22n;
    return {
        day,
        args: [scope.accountId, logCacheKey("0", scope.channelId), scope.channelId,
            logCacheKey(scope.channelId, String(start)), logCacheKey(scope.channelId, String(end)), scope.channelId.padStart(20, "0")]
    };
}

function streak(rows: { id?: unknown; side?: unknown; peer?: unknown; }[], now: number, today: number): Display | undefined {
    if (!Array.isArray(rows) || rows.length > rowLimit) return;
    const peerId = rows[0]?.peer;
    if (!isSnowflake(peerId)) return;
    const days = new Map<number, number>();
    const peerMessages = new Set<string>();
    for (const row of rows) {
        if (!isSnowflake(row?.id) || row.peer !== peerId || (row.side !== 1 && row.side !== 2)) return;
        const timestamp = Number(BigInt(row.id) >> 22n) + epoch;
        const day = Math.floor(timestamp / dayMs);
        if (timestamp > now || day < today - dayLimit) continue;
        days.set(day, (days.get(day) ?? 0) | row.side);
        if (row.side === 2) peerMessages.add(row.id);
    }
    const start = days.get(today) === 3 ? today : today - 1;
    let count = 0;
    while (count < dayLimit && days.get(start - count) === 3) count++;
    return { peerId, peerMessages, text: count > 0 ? "Série DM · " + count + " j (cache)" : undefined };
}

export function registerStreaks(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, stores, gateway } = host;
    if (ui?.supportsMessageAccessoryHeader !== true || typeof ui.currentPlace !== "function"
        || typeof ui.addMessageAccessory !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.on !== "function"
        || gateway?.messageCreate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;

    const currentPlace = ui.currentPlace.bind(ui);
    const read = stores.sql.bind(stores);
    let account: string | null | undefined;
    let active = true;
    let lookup: Lookup | undefined;
    let accessory: Remover | undefined;
    const settings = host.settings.define({
        streaksEnabled: { type: "switch", title: "Séries locales de messages privés", default: defaults.enabled === true, onChange: invalidate }
    });

    function foreground(): Scope | undefined {
        if (!active || settings.streaksEnabled !== true) return;
        try {
            const place = currentPlace();
            if (!isSnowflake(place.currentUserId) || !isSnowflake(place.channelId) || place.guildId != null
                || (account !== undefined && account !== place.currentUserId)) return;
            return { accountId: place.currentUserId, channelId: place.channelId };
        } catch { }
    }

    function selected(context: Context) {
        const { message, messageId, channelId, guildId, currentUserId } = context;
        const scope = foreground();
        if (!scope || !isSnowflake(messageId) || (channelId != null && channelId !== scope.channelId)
            || guildId != null || (currentUserId != null && currentUserId !== scope.accountId)) return;
        const author = message?.author?.id;
        if (message && (!isSnowflake(author) || author === scope.accountId || message.id !== messageId
            || message.channel_id !== scope.channelId || message.guild_id != null || (message.type !== 0 && message.type !== 19)
            || (message.flags !== undefined && (!Number.isInteger(message.flags) || message.flags < 0
                || message.flags > 0xffffffff || (message.flags & ineligibleFlags))))) return;
        return { scope, messageId, author };
    }

    function sameScope(left: Scope, right: Scope | undefined) {
        return left.accountId === right?.accountId && left.channelId === right.channelId;
    }

    function invalidate() {
        lookup = undefined;
        try { accessory?.update?.(); } catch { }
    }

    function changed(change: Change) {
        const entry = lookup;
        if (!entry || change?.channel_id !== entry.scope.channelId || change.guild_id != null
            || (entry.display && change.author && change.author.id !== entry.scope.accountId && change.author.id !== entry.display.peerId)) return;
        if (sameScope(entry.scope, foreground())) invalidate();
        else lookup = undefined;
    }

    async function readStreak(args: string[], time: number, day: number) {
        try {
            const rows = await read<{ id?: unknown; side?: unknown; peer?: unknown; }>(twoWayMessagesSql, ...args);
            return streak(rows, time, day);
        } catch { }
    }

    accessory = ui.addMessageAccessory({
        placement: "header",
        async render(context) {
            const selection = selected(context);
            if (!selection) return;
            const { scope, messageId, author } = selection;
            const time = now();
            const day = Math.floor(time / dayMs);
            if (!lookup || !sameScope(scope, lookup.scope) || lookup.day !== day) {
                const range = prepareRange(scope, time);
                if (!range) return;
                lookup = { scope, day, result: readStreak(range.args, time, day) };
            }
            const entry = lookup;
            const display = await entry.result;
            const current = selected(context);
            if (lookup !== entry || current?.messageId !== messageId || current.author !== author || !sameScope(scope, current.scope)
                || Math.floor(now() / dayMs) !== day) return;
            entry.display = display;
            if (display?.text && display.peerMessages.has(messageId) && (author === undefined || author === display.peerId)) {
                return { text: display.text };
            }
        }
    });
    if (typeof accessory.update !== "function") { accessory(); return; }

    host.on(gateway.messageCreate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        lookup = undefined;
        accessory?.();
        accessory = undefined;
    });

    return { title: "Streaks", description: "Affiche les jours consécutifs d’échanges réciproques observés dans le cache du DM ouvert, selon la date UTC." };
}
