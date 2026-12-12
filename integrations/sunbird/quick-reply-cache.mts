/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, nonVisibleLogMessageFlags, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

export interface QuickReplyScope { accountId: string; channelId: string; guildId: string | null; }
export interface QuickReplyTarget { id: string; author: string; }

const maxCachedMessages = 128;
const hiddenChannel = 1 << 17;

export const verifiedReplyChannel = `
WITH account AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), channel AS (
    SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2
), scope AS (
    SELECT 1 FROM account CROSS JOIN channel
    WHERE JSON_EXTRACT(account.doc, '$.id') = ?1
        AND JSON_EXTRACT(channel.doc, '$.id') = ?3
        AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & ${hiddenChannel}) = 0))
        AND JSON_TYPE(channel.doc, '$.type') = 'integer'
        AND ((?4 = '' AND JSON_EXTRACT(channel.doc, '$.type') IN (1, 3) AND JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL)
            OR (?4 <> '' AND JSON_EXTRACT(channel.doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13)
                AND COALESCE(JSON_EXTRACT(channel.doc, '$.guild_id'), ?4) = ?4))
)`;

const cachedMessagesSql = verifiedReplyChannel + `, recent AS MATERIALIZED (
    SELECT k, ${logCacheDocument} AS doc
    FROM messages WHERE k >= ?5 AND k < ?6 AND EXISTS (SELECT 1 FROM scope)
    ORDER BY k DESC LIMIT ${maxCachedMessages}
), candidates AS (
    SELECT k, doc, JSON_EXTRACT(doc, '$.id') AS id, JSON_EXTRACT(doc, '$.author.id') AS author
    FROM recent
), replies AS (
    SELECT k, id, author FROM candidates
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND LENGTH(CAST(id AS BLOB)) BETWEEN 17 AND 20
        AND id NOT GLOB '*[^0-9]*' AND INSTR(CAST(id AS BLOB), X'00') = 0 AND SUBSTR(id, 1, 1) <> '0'
        AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
        AND JSON_TYPE(doc, '$.author.id') = 'text' AND LENGTH(CAST(author AS BLOB)) BETWEEN 17 AND 20
        AND author NOT GLOB '*[^0-9]*' AND INSTR(CAST(author AS BLOB), X'00') = 0 AND SUBSTR(author, 1, 1) <> '0'
        AND (LENGTH(author) < 20 OR author <= '18446744073709551615')
        AND k = SUBSTR('00000000000000000000' || ?3, -20) || ':' || SUBSTR('00000000000000000000' || id, -20)
        AND JSON_EXTRACT(doc, '$.channel_id') = ?3 AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.ephemeral'), 'null') IN ('null', 'false')
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295
            AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
)`;

const withoutExcludedSql = cachedMessagesSql + `,
relationship_documents AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 8192 AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM relationships WHERE EXISTS (SELECT 1 FROM scope)
), excluded_authors AS MATERIALIZED (
    SELECT JSON_EXTRACT(doc, '$.id') AS id, JSON_EXTRACT(doc, '$.user.id') AS nestedId
    FROM relationship_documents
    WHERE (JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 2)
        OR JSON_TYPE(doc, '$.user_ignored') = 'true'
)
SELECT id, author FROM replies WHERE NOT EXISTS (
    SELECT 1 FROM excluded_authors WHERE excluded_authors.id = replies.author OR excluded_authors.nestedId = replies.author
) ORDER BY k DESC;`;
const includeAllSql = cachedMessagesSql + "\nSELECT id, author FROM replies ORDER BY k DESC;";

export async function recentReplyTargets(stores: MessageLogStores, scope: QuickReplyScope, excludeBlocked: boolean) {
    const { accountId, channelId, guildId } = scope;
    const prefix = channelId.padStart(20, "0") + ":";
    const rows = await stores.sql<{ id: unknown; author: unknown; }>(excludeBlocked ? withoutExcludedSql : includeAllSql,
        accountId, logCacheKey(guildId ?? "0", channelId), channelId, guildId ?? "", prefix, prefix + "~");
    if (!Array.isArray(rows) || rows.length > maxCachedMessages) return;
    const targets = new Map<string, QuickReplyTarget>();
    for (const row of rows) {
        if (!isSnowflake(row?.id) || !isSnowflake(row.author) || targets.has(row.id)) return;
        targets.set(row.id, { id: row.id, author: row.author });
    }
    return [...targets.values()];
}
