/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

export interface MessageLogScope { accountId: string; guildId: string; channelId: string; }
export interface MessageLogStores { sql<Row>(query: string, ...args: string[]): Promise<Row[]>; }

export const messageLogCacheRetryMs = 125;

const maxDocumentBytes = 256 * 1024;
const hiddenChannel = 1 << 17;
export const nonVisibleLogMessageFlags = (1 << 6) | (1 << 7) | (1 << 14) | (1 << 15);

export const logCacheDocument = `CASE WHEN LENGTH(CAST(v AS BLOB)) <= ${maxDocumentBytes}
    AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END`;

// Numbered arguments are the account ID, composite channel key, channel ID and guild ID.
export const verifiedLogChannel = `WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), channel AS (
    SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2
), scope AS (
    SELECT 1 FROM owner CROSS JOIN channel
    WHERE CAST(JSON_EXTRACT(owner.doc, '$.id') AS TEXT) = ?1
        AND CAST(JSON_EXTRACT(channel.doc, '$.id') AS TEXT) = ?3
        AND (JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(channel.doc, '$.guild_id') AS TEXT) = ?4)
        AND JSON_TYPE(channel.doc, '$.type') = 'integer' AND JSON_EXTRACT(channel.doc, '$.type') = 0
        AND COALESCE(JSON_TYPE(channel.doc, '$.nsfw'), 'false') = 'false'
        AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & ${hiddenChannel}) = 0))
)`;

export function logCacheKey(left: string, right: string) {
    return left.padStart(20, "0") + ":" + right.padStart(20, "0");
}

export function logScopeArgs({ accountId, guildId, channelId }: MessageLogScope) {
    if (!isSnowflake(accountId) || !isSnowflake(guildId) || !isSnowflake(channelId)) return;
    return [accountId, logCacheKey(guildId, channelId), channelId, guildId];
}

export function sameLogScope(left: MessageLogScope, right: MessageLogScope | undefined) {
    return left.accountId === right?.accountId && left.guildId === right.guildId && left.channelId === right.channelId;
}

export async function verifyMessageLogScope(stores: MessageLogStores, scope: MessageLogScope) {
    const args = logScopeArgs(scope);
    if (!args) return false;
    try {
        const rows = await stores.sql<{ result: unknown; }>(verifiedLogChannel + "\nSELECT 'verified' AS result FROM scope LIMIT 1", ...args);
        return rows.length === 1 && rows[0].result === "verified";
    } catch {
        return false;
    }
}
