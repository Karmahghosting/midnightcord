/* SPDX-License-Identifier: GPL-3.0-or-later */

import {
    logCacheDocument, logCacheKey, logScopeArgs, nonVisibleLogMessageFlags, verifiedLogChannel, verifiedPrivateLogChannel,
    verifyMessageLogScope, type MessageLogPlace, type MessageLogStores
} from "./message-log-cache-scope.mts";
import {
    decodeMessageLogAttachments, messageLogMediaKinds, messageLogMediaMask, messageLogMediaProjection, type MessageLogAttachment
} from "./message-logger-media.mts";
import { isSnowflake } from "./portable-settings.mjs";

export type ConfirmedMention = "direct" | "general";
type Present = {
    state: "present"; authorId: string; bot: boolean; content: string; editedTimestamp: string | null;
    mention?: ConfirmedMention; media?: number; attachments?: readonly MessageLogAttachment[];
};
type Snapshot = { state: "absent" | "excluded"; } | Present;
type WebhookWitness = { id: string; authorId: string; };
type Row = { state: unknown; authorId: unknown; bot: unknown; content: unknown; editedTimestamp: unknown; mentionKind?: unknown; mediaMask?: unknown; attachments?: unknown; };

const maxContentBytes = 4_000 * 4;
const maxContentUnits = 4_000 * 2;

function permittedLogChannel(exclusionsParam: "?5" | "?7", privateChannel: boolean) {
    const verified = privateChannel ? verifiedPrivateLogChannel : verifiedLogChannel;
    return verified + `, parent AS (
  SELECT JSON_TYPE(doc, '$.parent_id') AS kind, JSON_EXTRACT(doc, '$.parent_id') AS id FROM channel
), capture_scope AS (
  SELECT 1 FROM scope CROSS JOIN parent
  WHERE JSON_ARRAY_LENGTH(${exclusionsParam}) = 0 OR COALESCE(parent.kind, 'null') = 'null' OR (
    parent.kind = 'text' AND LENGTH(CAST(parent.id AS BLOB)) BETWEEN 17 AND 20
    AND INSTR(CAST(parent.id AS BLOB), X'00') = 0 AND parent.id NOT GLOB '*[^0-9]*'
    AND parent.id NOT GLOB '0*' AND parent.id <> ?3 AND (LENGTH(parent.id) < 20 OR parent.id <= '18446744073709551615')
    AND NOT EXISTS (SELECT 1 FROM JSON_EACH(${exclusionsParam}) AS excluded WHERE excluded.value = parent.id)
  )
)`;
}

// A missing message is a deletion witness only while the current channel remains permitted.
function snapshotQuery(checkMentions: boolean, checkMedia: boolean, privateChannel: boolean) {
    const mentionColumn = checkMentions ? ", e.mentionKind" : "";
    const mediaColumn = checkMedia ? ", e.mediaMask, e.attachments" : "";
    const mediaProjection = checkMedia ? messageLogMediaProjection : "";
    const mentionKind = checkMentions ?
        ", CASE WHEN EXISTS ("
        + " SELECT 1 FROM JSON_EACH(CASE WHEN JSON_TYPE(doc, '$.mentions') = 'array'"
        + " AND JSON_ARRAY_LENGTH(doc, '$.mentions') BETWEEN 1 AND 100 THEN JSON_EXTRACT(doc, '$.mentions') END) AS recipient"
        + " WHERE CASE recipient.type WHEN 'text' THEN recipient.value"
        + " WHEN 'object' THEN JSON_EXTRACT(recipient.value, '$.id') END = ?1"
        + " ) THEN 'direct'"
        + " WHEN JSON_TYPE(doc, '$.mention_everyone') = 'true' THEN 'general'"
        + " END AS mentionKind" : "";
    return permittedLogChannel("?7", privateChannel) + `, message AS (
  SELECT k, ${logCacheDocument} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM capture_scope)
), eligible AS (
  SELECT k, CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) AS authorId,
    CASE JSON_TYPE(doc, '$.author.bot') WHEN 'true' THEN 1 ELSE 0 END AS bot,
    JSON_EXTRACT(doc, '$.content') AS content, JSON_EXTRACT(doc, '$.edited_timestamp') AS editedTimestamp${mentionKind}${mediaProjection}
  FROM message WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?6
    AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
    AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR (?4 <> '' AND CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?4))
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND ((?9 = '' AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null')
      OR (?9 <> '' AND JSON_TYPE(doc, '$.webhook_id') = 'text' AND JSON_EXTRACT(doc, '$.webhook_id') = ?9
        AND JSON_TYPE(doc, '$.author.id') = 'text' AND JSON_EXTRACT(doc, '$.author.id') = ?10))
    AND JSON_TYPE(doc, '$.author') = 'object'
    AND LENGTH(CAST(authorId AS BLOB)) BETWEEN 17 AND 20
    AND INSTR(CAST(authorId AS BLOB), X'00') = 0 AND authorId NOT GLOB '*[^0-9]*'
    AND authorId NOT GLOB '0*' AND (LENGTH(authorId) < 20 OR authorId <= '18446744073709551615')
    AND (COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') = 'false'
      OR (?8 = '1' AND JSON_TYPE(doc, '$.author.bot') = 'true'))
    AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
      AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
    AND JSON_TYPE(doc, '$.content') = 'text'
    AND LENGTH(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB)) <= ${maxContentBytes}
    AND INSTR(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB), X'00') = 0
    AND INSTR(JSON_EXTRACT(doc, '$.content'), '||') = 0
    AND INSTR(JSON_EXTRACT(doc, '$.content'), CHAR(8203, 8204, 8203) || 'NC_WP:') <> 1
    AND COALESCE(JSON_TYPE(doc, '$.edited_timestamp'), 'null') IN ('null', 'text')
    AND LENGTH(CAST(COALESCE(editedTimestamp, '') AS BLOB)) <= 35
    AND INSTR(CAST(COALESCE(editedTimestamp, '') AS BLOB), X'00') = 0
)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM capture_scope) THEN 'excluded'
  WHEN m.k IS NULL THEN 'absent' WHEN e.k IS NOT NULL THEN 'present' ELSE 'unproven' END AS state,
  e.authorId, e.bot, e.content, e.editedTimestamp${mentionColumn}${mediaColumn}
FROM scope LEFT JOIN message m ON 1 = 1 LEFT JOIN eligible e ON e.k = m.k LIMIT 1
`;
}

function snapshotQueries(privateChannel: boolean) {
    return [
        snapshotQuery(false, false, privateChannel), snapshotQuery(false, true, privateChannel),
        snapshotQuery(true, false, privateChannel), snapshotQuery(true, true, privateChannel)
    ];
}

const serverSnapshots = snapshotQueries(false);
const privateSnapshots = snapshotQueries(true);

function knownTimestamp(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 35) return false;
    const match = /^(\d{4})-(\d\d)-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/.exec(value);
    if (!match || !Number.isFinite(Date.parse(value))) return false;
    const [, year, month, day] = match;
    const localDate = new Date(Date.parse(year + "-" + month + "-" + day + "T00:00:00Z"));
    return Number.isFinite(localDate.getTime()) && localDate.getUTCDate() === Number(day);
}

const captureVerification = `
SELECT CASE WHEN EXISTS (SELECT 1 FROM capture_scope) THEN 'verified' ELSE 'excluded' END AS result FROM scope LIMIT 1`;
const verifyCaptureSql = permittedLogChannel("?5", false) + captureVerification;
const verifyPrivateCaptureSql = permittedLogChannel("?5", true) + captureVerification;

export async function verifyMessageLoggerCapture(stores: MessageLogStores, scope: MessageLogPlace, excludedChannels: readonly string[]) {
    if (!excludedChannels.length) return await verifyMessageLogScope(stores, scope, true) ? "verified" : undefined;
    const args = logScopeArgs(scope, true);
    if (!args) return;
    try {
        const query = scope.guildId === null ? verifyPrivateCaptureSql : verifyCaptureSql;
        const rows = await stores.sql<{ result: unknown; }>(query, ...args, JSON.stringify(excludedChannels));
        const result = rows.length === 1 ? rows[0].result : undefined;
        if (result === "verified" || result === "excluded") return result;
    } catch { }
}

export function createMessageLoggerCache(stores: MessageLogStores) {
    return async function readMessage(
        scope: MessageLogPlace, id: string, excludedChannels: readonly string[] = [], allowBots = false, checkMentions = false, checkMedia = false,
        webhook?: WebhookWitness
    ): Promise<Snapshot | undefined> {
        const privateChannel = scope.guildId === null;
        const args = logScopeArgs(scope, true);
        if (!args || !isSnowflake(id)
            || (webhook !== undefined && (privateChannel || !isSnowflake(webhook?.id) || !isSnowflake(webhook.authorId)))) return;
        try {
            const queries = privateChannel ? privateSnapshots : serverSnapshots;
            const query = queries[Number(checkMentions) * 2 + Number(checkMedia)];
            const rows = await stores.sql<Row>(query, ...args, logCacheKey(scope.channelId, id), id,
                JSON.stringify(excludedChannels), allowBots === true ? "1" : "0", webhook?.id ?? "", webhook?.authorId ?? "");
            if (rows.length !== 1) return;
            const row = rows[0];
            if (row.state === "absent" || row.state === "excluded") return { state: row.state };
            if (row.state !== "present" || !isSnowflake(row.authorId) || (webhook && row.authorId !== webhook.authorId)
                || (row.bot !== 0 && (row.bot !== 1 || allowBots !== true))
                || typeof row.content !== "string"
                || row.content.length > maxContentUnits || row.content.includes("||")
                || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Bidi_Control}\p{Surrogate}]/u.test(row.content)
                || (row.editedTimestamp !== null && !knownTimestamp(row.editedTimestamp))) return;
            const mention = checkMentions && row.authorId !== scope.accountId
                && (row.mentionKind === "direct" || row.mentionKind === "general") ? row.mentionKind : undefined;
            const media = checkMedia ? messageLogMediaMask(row.mediaMask) : undefined;
            const attachments = media !== undefined && (media & messageLogMediaKinds.attachment) !== 0
                ? decodeMessageLogAttachments(row.attachments) : undefined;
            return {
                state: "present", authorId: row.authorId, bot: row.bot === 1, content: row.content, editedTimestamp: row.editedTimestamp,
                ...(mention && { mention }), ...(media !== undefined && { media }), ...(attachments && { attachments })
            };
        } catch { }
    };
}
