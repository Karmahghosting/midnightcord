/*
 * Midnightcord port of ForceOwnerCrown by D3SOX and Nickyux.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, nonVisibleLogMessageFlags, sameLogScope, type MessageLogScope, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId: string | null; guildId: string | null; channelId: string | null; };
type Context = { messageId: string; currentUserId?: string | null; channelId?: string | null; message?: { id: string; channel_id: string; }; };
type Badge = { text: string; color: number; icons: { svg: string; color: number; }[]; };
type Remove = { (): void; update?(): void; };
type Entry = { promise?: Promise<Badge | undefined>; resolve?(badge?: Badge): void; result?: Badge; };
type View = { scope: MessageLogScope; entries: Map<string, Entry>; queue: string[]; };

interface Host {
    settings: { define(schema: {
        forceOwnerCrownEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly forceOwnerCrownEnabled: boolean; }; };
    stores?: MessageLogStores;
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): Place;
        addMessageAccessory?(options: {
            placement: "header"; render(context: Context): Badge | undefined | Promise<Badge | undefined>;
        }): Remove;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Couronne du propriétaire";
const gold = 0xfff0b232;
const crown: Badge = {
    text: "♛ Propriétaire du serveur",
    color: gold,
    icons: [{
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path fill="currentColor" d="M2 5l4.3 2.8L10 3l3.7 4.8L18 5l-2 9H4L2 5Zm3 11h10v1.5H5V16Z"/></svg>',
        color: gold
    }]
};
const maxCached = 256;
const batchSize = 24;
const refreshMs = 45_000;
const hiddenChannel = 1 << 17;

// Desktop accessories can provide just the drawn message ID. The cache must confirm the
// account, channel, guild, owner, and message together. The projection returns no message text.
function crownsSql(count: number) {
    const placeholders = Array.from({ length: count }, (_, index) => `(?${index * 2 + 6}, ?${index * 2 + 7})`).join(", ");
    return `WITH account AS (
        SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
    ), channel AS (
        SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2
    ), guild AS (
        SELECT ${logCacheDocument} AS doc FROM guilds WHERE k = ?5
    ), scope AS (
        SELECT COALESCE(JSON_EXTRACT(guild.doc, '$.properties.owner_id'), JSON_EXTRACT(guild.doc, '$.owner_id')) AS owner
        FROM account CROSS JOIN channel CROSS JOIN guild
        WHERE JSON_EXTRACT(account.doc, '$.id') = ?1
            AND JSON_EXTRACT(channel.doc, '$.id') = ?3
            AND COALESCE(JSON_EXTRACT(channel.doc, '$.guild_id'), ?4) = ?4
            AND JSON_TYPE(channel.doc, '$.type') = 'integer'
            AND JSON_EXTRACT(channel.doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13, 15, 16)
            AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
                AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & ${hiddenChannel}) = 0))
            AND COALESCE(JSON_EXTRACT(guild.doc, '$.properties.id'), ?4) = ?4
            AND COALESCE(JSON_EXTRACT(guild.doc, '$.id'), ?4) = ?4
            AND COALESCE(JSON_TYPE(guild.doc, '$.properties.owner_id'), JSON_TYPE(guild.doc, '$.owner_id')) = 'text'
            AND (JSON_EXTRACT(guild.doc, '$.properties.owner_id') IS NULL OR JSON_EXTRACT(guild.doc, '$.owner_id') IS NULL
                OR JSON_EXTRACT(guild.doc, '$.properties.owner_id') = JSON_EXTRACT(guild.doc, '$.owner_id'))
    ), requested(id, entry) AS (VALUES ${placeholders}), messages_for_view AS (
        SELECT requested.id, ${logCacheDocument} AS doc FROM requested JOIN messages ON messages.k = requested.entry
    )
    SELECT row.id FROM scope CROSS JOIN messages_for_view AS row
    WHERE JSON_EXTRACT(row.doc, '$.id') = row.id AND JSON_EXTRACT(row.doc, '$.channel_id') = ?3
        AND COALESCE(JSON_EXTRACT(row.doc, '$.guild_id'), ?4) = ?4
        AND JSON_EXTRACT(row.doc, '$.author.id') = scope.owner
        AND LENGTH(CAST(scope.owner AS BLOB)) BETWEEN 17 AND 20
        AND INSTR(CAST(scope.owner AS BLOB), X'00') = 0 AND scope.owner NOT GLOB '*[^0-9]*'
        AND scope.owner NOT GLOB '0*' AND (LENGTH(scope.owner) < 20 OR scope.owner <= '18446744073709551615')
        AND JSON_EXTRACT(row.doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(row.doc, '$.webhook_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(row.doc, '$.author.bot'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(row.doc, '$.author.system'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(row.doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(row.doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(row.doc, '$.redacted'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(row.doc, '$.flags') IS NULL OR (JSON_TYPE(row.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(row.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(row.doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
    LIMIT ${count}`;
}

export function registerForceOwnerCrown(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, sleep, stores } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAccessory !== "function" || typeof stores?.sql !== "function"
        || typeof sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const sql = stores.sql.bind(stores);
    const wait = sleep.bind(host);
    let active = true;
    let activeAccount: string | undefined;
    let draining = false;
    let scheduled = false;
    let view: View | undefined;
    let decoration: Remove | undefined;

    function clear() {
        const previous = view;
        view = undefined;
        for (const entry of previous?.entries.values() ?? []) entry.resolve?.();
    }

    function refresh() {
        clear();
        try { decoration?.update?.(); } catch { }
    }

    const settings = host.settings.define({
        forceOwnerCrownEnabled: {
            type: "switch", title: "Afficher la couronne du propriétaire du serveur", default: defaults.enabled === true, onChange: refresh
        }
    });

    function foreground(): MessageLogScope | undefined {
        if (!active || settings.forceOwnerCrownEnabled !== true) return;
        try {
            const { currentUserId: accountId, guildId, channelId } = currentPlace();
            if (isSnowflake(accountId) && isSnowflake(guildId) && isSnowflake(channelId)
                && (activeAccount === undefined || activeAccount === accountId)) return { accountId, guildId, channelId };
        } catch { }
    }

    async function read({ accountId, guildId, channelId }: MessageLogScope, ids: string[]) {
        try {
            const rows = await sql<{ id: unknown; }>(crownsSql(ids.length), accountId, logCacheKey(guildId, channelId),
                channelId, guildId, guildId.padStart(20, "0"), ...ids.flatMap(id => [id, logCacheKey(channelId, id)]));
            if (rows.length <= ids.length) return new Set(rows.map(row => row.id).filter(isSnowflake));
        } catch { }
        return new Set<string>();
    }

    async function drain() {
        try {
            while (view?.queue.length) {
                const current = view;
                const { scope } = current;
                if (!sameLogScope(scope, foreground())) { clear(); return; }
                const ids = current.queue.splice(0, batchSize);
                const owners = await read(scope, ids);
                if (view !== current) continue;
                if (!sameLogScope(scope, foreground())) { clear(); return; }
                for (const id of ids) {
                    const entry = current.entries.get(id);
                    if (!entry) continue;
                    entry.result = owners.has(id) ? crown : undefined;
                    entry.resolve?.(entry.result);
                    entry.resolve = undefined;
                    entry.promise = undefined;
                }
            }
        } finally { draining = false; }
    }

    function scheduleRefresh() {
        if (scheduled) return;
        scheduled = true;
        void Promise.resolve().then(() => wait(refreshMs)).then(() => {
            scheduled = false;
            if (active && view) refresh();
        }, () => { scheduled = false; });
    }

    decoration = ui.addMessageAccessory({
        placement: "header",
        render({ message, messageId, currentUserId, channelId }) {
            const scope = foreground();
            if (!scope || !isSnowflake(messageId) || (currentUserId != null && currentUserId !== scope.accountId)
                || (channelId != null && channelId !== scope.channelId)
                || (message != null && (message.id !== messageId || message.channel_id !== scope.channelId))) return;
            if (!view || !sameLogScope(scope, view.scope)) {
                clear();
                view = { scope, entries: new Map(), queue: [] };
            }
            const existing = view.entries.get(messageId);
            if (existing) return existing.promise ?? existing.result;
            if (view.entries.size >= maxCached) {
                const obsolete = [...view.entries].find(([, entry]) => !entry.promise);
                if (!obsolete) return;
                view.entries.delete(obsolete[0]);
            }
            const entry: Entry = {};
            entry.promise = new Promise(resolve => { entry.resolve = resolve; });
            view.entries.set(messageId, entry);
            view.queue.push(messageId);
            if (!draining) {
                draining = true;
                void Promise.resolve().then(drain);
            }
            scheduleRefresh();
            return entry.promise;
        }
    });

    host.onAccountSwitch(accountId => { activeAccount = accountId; refresh(); });
    host.onUnload(() => {
        active = false;
        clear();
        try { decoration?.(); } catch { }
        decoration = undefined;
    });

    return { title, description: "Identifie le propriétaire du serveur sur ses messages à partir du cache local du compte actif.", refresh };
}
