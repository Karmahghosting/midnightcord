/* SPDX-License-Identifier: GPL-3.0-or-later */

import { normalizeSunbirdGifRows } from "./gif-folder-import.mjs";
import {
    logCacheDocument, logCacheKey, logScopeArgs, nonVisibleLogMessageFlags, verifiedLogChannel, verifiedPrivateLogChannel,
    type MessageLogStores
} from "./message-log-cache-scope.mts";
import {
    cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, effectiveCachedPermissions,
    verifyMessageLogLibraryChannel, type CachedChannelPermissions
} from "./message-logger-library-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";

interface Host {
    stores?: MessageLogStores;
    discord?: { foregroundUser?(): string | null; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        openUrl?(url: string): void;
    };
}

type Outcome = "opened" | "missing" | "unavailable" | "stale" | "busy";
type Match = CachedChannelPermissions & { message: unknown; };
const history = (1n << 10n) | (1n << 16n); // VIEW_CHANNEL and READ_MESSAGE_HISTORY
const hiddenFlags = nonVisibleLogMessageFlags | (1 << 2); // Also skip suppressed embeds.
const guildAccess = verifiedLogChannel + cachePermissionSources + `, access AS (
    SELECT ${cachedChannelPermissionFields} ${cachePermissionChannel}
)`;
const privateAccess = verifiedPrivateLogChannel + `, access AS (
    SELECT 1 AS visible FROM scope CROSS JOIN channel WHERE ?5 = '' AND ?6 = ''
        AND COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null', 'false')
)`;

// Match the shared URL itself, never a sender-supplied preview, proxy, substring or message ID.
// Only the message ID and permission fields leave SQLite. Limit the indexed range before examining JSON.
const matchSql = `, recent AS MATERIALIZED (
    SELECT k, ${logCacheDocument} AS doc FROM messages
    WHERE k >= ?7 AND k < ?8 AND EXISTS (SELECT 1 FROM access)
    ORDER BY k DESC LIMIT 100
), candidates AS (
    SELECT k, doc, JSON_EXTRACT(doc, '$.id') AS id, JSON_EXTRACT(doc, '$.author.id') AS author
    FROM recent WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_TYPE(doc, '$.author.id') = 'text'
        AND JSON_EXTRACT(doc, '$.channel_id') = ?3 AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.ephemeral'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${hiddenFlags}) = 0))
), matches AS (
    SELECT k, id FROM candidates
    WHERE k = SUBSTR('00000000000000000000' || ?3, -20) || ':' || SUBSTR('00000000000000000000' || id, -20)
        AND LENGTH(author) BETWEEN 17 AND 20 AND author NOT GLOB '*[^0-9]*' AND SUBSTR(author, 1, 1) <> '0'
        AND INSTR(CAST(author AS BLOB), X'00') = 0 AND (LENGTH(author) < 20 OR author <= '18446744073709551615')
        AND NOT EXISTS (
            SELECT 1 FROM relationships WHERE k IN (author, SUBSTR('00000000000000000000' || author, -20))
                AND (COALESCE(JSON_EXTRACT(${logCacheDocument}, '$.type'), 2) = 2
                    OR JSON_EXTRACT(${logCacheDocument}, '$.user_ignored') = 1)
        )
        AND (
            (JSON_TYPE(doc, '$.content') = 'text' AND TRIM(JSON_EXTRACT(doc, '$.content'), CHAR(9, 10, 13, 32)) = ?9)
            OR (JSON_TYPE(doc, '$.embeds') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.embeds') <= 10 AND EXISTS (
                SELECT 1 FROM JSON_EACH(doc, '$.embeds') AS e WHERE e.type = 'object'
                    AND JSON_EXTRACT(e.value, '$.type') IN ('gifv', 'video', 'image')
                    AND ?9 IN (JSON_EXTRACT(e.value, '$.url'), JSON_EXTRACT(e.value, '$.video.url'), JSON_EXTRACT(e.value, '$.image.url'))
            ))
            OR (JSON_TYPE(doc, '$.attachments') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.attachments') <= 10 AND EXISTS (
                SELECT 1 FROM JSON_EACH(doc, '$.attachments') AS a WHERE a.type = 'object'
                    AND JSON_EXTRACT(a.value, '$.url') = ?9
                    AND SUBSTR(COALESCE(JSON_EXTRACT(a.value, '$.filename'), ''), 1, 8) <> 'SPOILER_'
                    AND COALESCE(JSON_TYPE(a.value, '$.ephemeral'), 'null') IN ('null', 'false')
            ))
        )
)
SELECT access.*, (SELECT id FROM matches ORDER BY k DESC LIMIT 1) AS message FROM access LIMIT 2`;

export function createGifOriginalMessage(host: Host, accountId: string, gif: { url: string; }, isCurrent: () => boolean) {
    const { ui, discord, stores } = host;
    if (!isSnowflake(accountId) || typeof stores?.sql !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.openUrl !== "function" || typeof discord?.foregroundUser !== "function") return;
    const url = normalizeSunbirdGifRows([{ url: gif.url }]).gifs[0]?.url;
    if (!url || url !== gif.url) return;
    const where = ui.currentPlace.bind(ui);
    const foreground = discord.foregroundUser.bind(discord);
    const open = ui.openUrl.bind(ui);
    let place;
    try { place = where(); } catch { return; }
    if (!place) return;
    const { channelId, guildId } = place;
    if (place.currentUserId !== accountId || !isSnowflake(channelId) || !(guildId === null || isSnowflake(guildId))) return;
    const scope = { accountId, channelId, guildId };
    const args = logScopeArgs(scope, true);
    if (!args) return;
    args.push(guildId?.padStart(20, "0") ?? "", guildId ? logCacheKey(guildId, accountId) : "");
    const query = (guildId ? guildAccess : privateAccess) + matchSql;
    let busy = false;

    function samePlace() {
        try {
            const now = where();
            return foreground() === accountId && now.currentUserId === accountId && now.channelId === channelId && now.guildId === guildId;
        } catch { return false; }
    }
    if (!samePlace()) return;
    function valid() {
        try { return isCurrent() && samePlace(); } catch { return false; }
    }

    return async (): Promise<Outcome> => {
        if (!valid()) return "stale";
        if (busy) return "busy";
        busy = true;
        try {
            if (guildId) {
                const access = await verifyMessageLogLibraryChannel(stores, { ...scope, guildId });
                if (!valid()) return "stale";
                if (!access) return "unavailable";
            }
            // Re-read the exact message and channel permissions before navigation, even if a newer GIF appeared.
            let prefix = channelId.padStart(20, "0") + ":";
            let id: string | undefined;
            for (let pass = 0; pass < 2; pass++) {
                const rows = await stores.sql<Match>(query, ...args, prefix, prefix + "~", url);
                if (!valid()) return "stale";
                if (rows.length !== 1) return "unavailable";
                const [row] = rows;
                if (guildId) {
                    const bits = effectiveCachedPermissions({ ...scope, guildId }, row);
                    if (bits === undefined || (bits & history) !== history) return "unavailable";
                }
                if (row.message === null) return "missing";
                if (!isSnowflake(row.message) || (id && id !== row.message)) return "unavailable";
                id = row.message;
                prefix = logCacheKey(channelId, id);
            }
            if (!id || !valid()) return "stale";
            open(`discord://-/channels/${guildId ?? "@me"}/${channelId}/${id}`);
            return "opened";
        } catch { return valid() ? "unavailable" : "stale"; }
        finally { busy = false; }
    };
}
