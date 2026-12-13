/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, logScopeArgs, nonVisibleLogMessageFlags,
    type MessageLogScope, type MessageLogStores } from "./message-log-cache-scope.mts";
import { cachePermissionChannel, cachePermissionSourcesFor, cachedChannelPermissionFields,
    effectiveCachedPermissions, type CachedChannelPermissions } from "./message-logger-library-cache.mts";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";

export const roleTags = [
    { key: "OWNER", suffix: "Owner", label: "Propriétaire" },
    { key: "ADMINISTRATOR", suffix: "Administrator", label: "Admin" },
    { key: "MODERATOR_STAFF", suffix: "ModeratorStaff", label: "Staff", bits: (1n << 5n) | (1n << 4n) | (1n << 28n) },
    { key: "MODERATOR", suffix: "Moderator", label: "Modo", bits: (1n << 13n) | (1n << 1n) | (1n << 2n) },
    { key: "VOICE_MODERATOR", suffix: "VoiceModerator", label: "Modo vocal", bits: (1n << 24n) | (1n << 22n) | (1n << 23n) },
    { key: "CHAT_MODERATOR", suffix: "ChatModerator", label: "Modo chat", bits: 1n << 40n }
] as const;

const viewChannel = 1n << 10n;

// The active account proves the channel; the member row belongs to the exact message author.
// Only role permissions and the timeout are returned. The message contents are never projected.
const tagSql = verifiedReplyChannel + cachePermissionSourcesFor("?7") + `,
message_doc AS (
    SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?8 AND EXISTS (SELECT 1 FROM scope)
)
SELECT ${cachedChannelPermissionFields},
    (SELECT CASE WHEN JSON_TYPE(doc, '$.communication_disabled_until') = 'text'
        THEN JSON_EXTRACT(doc, '$.communication_disabled_until')
        WHEN COALESCE(JSON_TYPE(doc, '$.communication_disabled_until'), 'null') <> 'null' THEN '' END
        FROM member_doc) AS timeout
${cachePermissionChannel} AND ?4 <> '' AND JSON_EXTRACT(channel.doc, '$.type') IN (0, 5)
    AND EXISTS (
        SELECT 1 FROM message_doc
        WHERE JSON_EXTRACT(doc, '$.id') = ?9 AND JSON_EXTRACT(doc, '$.channel_id') = ?3
            AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
            AND JSON_EXTRACT(doc, '$.author.id') = ?7
            AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'false') = 'false'
            AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
            AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(doc, '$.ephemeral'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_EXTRACT(doc, '$.state'), '') <> 'SEND_FAILED'
            AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
                AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295
                AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
    ) LIMIT 1`;

type RoleWitness = { owner: boolean; bits: bigint; };

export async function readMoreUserTagsPermissions(stores: MessageLogStores, scope: MessageLogScope,
    messageId: string, authorId: string): Promise<RoleWitness | undefined> {
    const args = logScopeArgs(scope);
    if (!args) return;
    try {
        const rows = await stores.sql<CachedChannelPermissions & { timeout: unknown; }>(tagSql, ...args,
            scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, authorId), authorId, logCacheKey(scope.channelId, messageId), messageId);
        if (rows.length !== 1) return;
        const [row] = rows;
        const bits = effectiveCachedPermissions({ ...scope, accountId: authorId }, row);
        if (bits === undefined || (bits & viewChannel) === 0n) return;
        if (bits !== -1n && row.timeout != null) {
            const until = typeof row.timeout === "string" ? Date.parse(row.timeout) : NaN;
            if (!Number.isFinite(until) || until > Date.now()) return;
        }
        return { owner: row.owner === authorId, bits };
    } catch { }
}
