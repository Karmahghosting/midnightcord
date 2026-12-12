/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, logScopeArgs, type MessageLogStores, nonVisibleLogMessageFlags, verifiedPrivateLogChannel } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

export type PrivatePreviewRow = { id?: unknown; channel?: unknown; author?: unknown; content?: unknown; };

const candidateLimit = 1024;
const sourceLimit = 12;
const previewLimit = 5;
const maxSourceLength = 800;

// Match the single recipient selected in the native user menu before reading any message rows.
// Zero-guild keys bound the search to recent cached private conversations on this account.
const contactSql = `
WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND JSON_EXTRACT(${logCacheDocument}, '$.id') = ?1
), recent_private AS MATERIALIZED (
    SELECT LTRIM(SUBSTR(k, 22), '0') AS id, ${logCacheDocument} AS doc FROM channels
    WHERE k >= '00000000000000000000:' AND k < '00000000000000000000;'
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*'
        AND EXISTS (SELECT 1 FROM owner)
    ORDER BY k DESC LIMIT ${candidateLimit}
)
SELECT id FROM recent_private
WHERE JSON_EXTRACT(doc, '$.id') = id
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 1
    AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND JSON_TYPE(doc, '$.recipients') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.recipients') = 1
    AND JSON_EXTRACT(doc, '$.recipients[0].id') = ?2
LIMIT 2;`;

const directMessagesSql = verifiedPrivateLogChannel + `,
direct AS (
    SELECT 1 FROM scope CROSS JOIN channel
    WHERE JSON_EXTRACT(channel.doc, '$.type') = 1
        AND JSON_TYPE(channel.doc, '$.recipients') = 'array' AND JSON_ARRAY_LENGTH(channel.doc, '$.recipients') = 1
        AND JSON_EXTRACT(channel.doc, '$.recipients[0].id') = ?5
), recent AS MATERIALIZED (
    SELECT LTRIM(SUBSTR(k, 22), '0') AS id, ${logCacheDocument} AS doc FROM messages
    WHERE k >= ?6 AND k < ?7 AND EXISTS (SELECT 1 FROM direct)
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*'
    ORDER BY k DESC LIMIT ${sourceLimit}
)
SELECT id, ?3 AS channel,
    SUBSTR(COALESCE(JSON_EXTRACT(doc, '$.author.global_name'), JSON_EXTRACT(doc, '$.author.username')), 1, 80) AS author,
    SUBSTR(JSON_EXTRACT(doc, '$.content'), 1, ${maxSourceLength}) AS content
FROM recent
WHERE JSON_EXTRACT(doc, '$.id') = id AND JSON_EXTRACT(doc, '$.channel_id') = ?3
    AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
    AND JSON_EXTRACT(doc, '$.author.id') IN (?1, ?5)
    AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.ephemeral'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND JSON_TYPE(doc, '$.content') = 'text'
ORDER BY LENGTH(id) DESC, id DESC LIMIT ${previewLimit};`;

export async function readPrivateConversationPreview(stores: MessageLogStores,
    scope: { account: string; peer: string; foreground: string | null; }, current: () => boolean) {
    const { account, peer, foreground } = scope;
    if (!isSnowflake(account) || !isSnowflake(peer) || account === peer || !current()) return;
    if (foreground) {
        const args = logScopeArgs({ accountId: account, channelId: foreground, guildId: null }, true);
        if (!args) return;
        const verified = await stores.sql<{ result: unknown; }>(verifiedPrivateLogChannel + "\nSELECT 1 AS result FROM scope LIMIT 1;", ...args);
        if (!current() || verified.length !== 1 || verified[0].result !== 1) return;
    }
    const candidates = await stores.sql<{ id: unknown; }>(contactSql, account, peer);
    if (!current() || candidates.length !== 1 || !isSnowflake(candidates[0].id)) return;
    const channelId = candidates[0].id;
    const args = [account, logCacheKey("0", channelId), channelId, ""];
    const prefix = channelId.padStart(20, "0") + ":";
    const rows = await stores.sql<PrivatePreviewRow>(directMessagesSql, ...args, peer, prefix, prefix + "~");
    if (current() && rows.length <= previewLimit) return { channelId, rows };
}
