/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

export interface MessageLogPlace { accountId: string; guildId: string | null; channelId: string; }
export interface MessageLogScope extends MessageLogPlace { guildId: string; }
export interface MessageLogStores { sql<Row>(query: string, ...args: string[]): Promise<Row[]>; }

export const messageLogCacheRetryMs = 125;

const maxDocumentBytes = 256 * 1024;
const hiddenChannel = 1 << 17;
export const nonVisibleLogMessageFlags = (1 << 6) | (1 << 7) | (1 << 14) | (1 << 15);

export const logCacheDocument = `CASE WHEN LENGTH(CAST(v AS BLOB)) <= ${maxDocumentBytes}
    AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END`;

// Numbered arguments are the account ID, composite channel key, channel ID and guild ID.
const exactLogChannel = `WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), channel AS (
    SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2
), scope AS (
    SELECT 1 FROM owner CROSS JOIN channel
    WHERE CAST(JSON_EXTRACT(owner.doc, '$.id') AS TEXT) = ?1
        AND CAST(JSON_EXTRACT(channel.doc, '$.id') AS TEXT) = ?3
        AND JSON_TYPE(channel.doc, '$.type') = 'integer'
        AND COALESCE(JSON_TYPE(channel.doc, '$.nsfw'), 'false') = 'false'
        AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & ${hiddenChannel}) = 0))`;

export const verifiedLogChannel = exactLogChannel + `
        AND (JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(channel.doc, '$.guild_id') AS TEXT) = ?4)
        AND JSON_EXTRACT(channel.doc, '$.type') = 0
)`;

const verifiedGuildVoiceScope = exactLogChannel + `
        AND (JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(channel.doc, '$.guild_id') AS TEXT) = ?4)`;

export const verifiedVoiceLogChannel = verifiedGuildVoiceScope + `
        AND JSON_EXTRACT(channel.doc, '$.type') = 2
)`;

export const verifiedVoiceOrStageLogChannel = verifiedGuildVoiceScope + `
        AND JSON_EXTRACT(channel.doc, '$.type') IN (2, 13)
)`;

export const verifiedPrivateLogChannel = exactLogChannel + `
        AND ?4 = '' AND JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL
        AND JSON_EXTRACT(channel.doc, '$.type') IN (1, 3)
        AND COALESCE(JSON_TYPE(channel.doc, '$.parent_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'null') IN ('null', 'false')
)`;

export function logCacheKey(left: string, right: string) {
    return left.padStart(20, "0") + ":" + right.padStart(20, "0");
}

export function logScopeArgs({ accountId, guildId, channelId }: MessageLogPlace, allowPrivate = false) {
    if (!isSnowflake(accountId) || !isSnowflake(channelId)
        || !(isSnowflake(guildId) || (allowPrivate && guildId === null))) return;
    return [accountId, logCacheKey(guildId ?? "0", channelId), channelId, guildId ?? ""];
}

export function sameLogScope(left: MessageLogPlace, right: MessageLogPlace | undefined) {
    return left.accountId === right?.accountId && left.guildId === right.guildId && left.channelId === right.channelId;
}

export async function verifyMessageLogScope(stores: MessageLogStores, scope: MessageLogPlace, allowPrivate = false) {
    const args = logScopeArgs(scope, allowPrivate);
    if (!args) return false;
    try {
        const query = scope.guildId === null ? verifiedPrivateLogChannel : verifiedLogChannel;
        const rows = await stores.sql<{ result: unknown; }>(query + "\nSELECT 'verified' AS result FROM scope LIMIT 1", ...args);
        return rows.length === 1 && rows[0].result === "verified";
    } catch {
        return false;
    }
}
