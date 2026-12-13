/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, logScopeArgs, type MessageLogPlace, type MessageLogStores, nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";

const exactExpressionMessage = verifiedReplyChannel + `, selected AS (
    SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
)
SELECT JSON_OBJECT(
    'id', JSON_EXTRACT(selected.doc, '$.id'), 'channel_id', JSON_EXTRACT(selected.doc, '$.channel_id'),
    'guild_id', JSON_EXTRACT(selected.doc, '$.guild_id'), 'type', JSON_EXTRACT(selected.doc, '$.type'),
    'flags', COALESCE(JSON_EXTRACT(selected.doc, '$.flags'), 0),
    'content', CASE WHEN JSON_TYPE(selected.doc, '$.content') = 'text' AND LENGTH(CAST(JSON_EXTRACT(selected.doc, '$.content') AS BLOB)) <= 32000
        THEN JSON_EXTRACT(selected.doc, '$.content') END,
    'reactions', JSON_EXTRACT(selected.doc, '$.reactions'), 'sticker_items', JSON_EXTRACT(selected.doc, '$.sticker_items'),
    'stickers', JSON_EXTRACT(selected.doc, '$.stickers')) AS message
FROM scope CROSS JOIN channel CROSS JOIN selected
WHERE JSON_EXTRACT(selected.doc, '$.id') = ?6 AND JSON_EXTRACT(selected.doc, '$.channel_id') = ?3
    AND COALESCE(JSON_EXTRACT(selected.doc, '$.guild_id'), ?4) = ?4
    AND JSON_TYPE(selected.doc, '$.type') = 'integer' AND JSON_EXTRACT(selected.doc, '$.type') IN (0, 19)
    AND COALESCE(JSON_TYPE(selected.doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(selected.doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(selected.doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(selected.doc, '$.ephemeral'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.is_message_request'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.is_spam'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(selected.doc, '$.flags') IS NULL OR (JSON_TYPE(selected.doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(selected.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(selected.doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
LIMIT 1`;

export async function readCachedExpressionMessage(stores: MessageLogStores, scope: MessageLogPlace, messageId: string): Promise<unknown> {
    const args = logScopeArgs(scope, true);
    if (!args || !isSnowflake(messageId)) return;
    const rows = await stores.sql<{ message: unknown; }>(exactExpressionMessage, ...args, logCacheKey(scope.channelId, messageId), messageId);
    const raw = rows[0]?.message;
    if (rows.length === 1 && typeof raw === "string" && raw.length <= 256 * 1024) return JSON.parse(raw);
}
