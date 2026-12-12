/* SPDX-License-Identifier: GPL-3.0-or-later */

import {
    logCacheDocument, logCacheKey, logScopeArgs, nonVisibleLogMessageFlags, verifiedLogChannel,
    type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Present = { state: "present"; authorId: string; content: string; editedTimestamp: string | null; };
type Snapshot = { state: "absent"; } | Present;
type Row = { state: unknown; authorId: unknown; content: unknown; editedTimestamp: unknown; };

const maxContentBytes = 4_000 * 4;
const maxContentUnits = 4_000 * 2;

// The sole negative witness is a missing physical row in a verified account and channel.
const snapshotSql = verifiedLogChannel + `, message AS (
  SELECT k, ${logCacheDocument} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), eligible AS (
  SELECT k, CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) AS authorId,
    JSON_EXTRACT(doc, '$.content') AS content, JSON_EXTRACT(doc, '$.edited_timestamp') AS editedTimestamp
  FROM message WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?6
    AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
    AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?4)
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
    AND JSON_TYPE(doc, '$.author') = 'object'
    AND LENGTH(CAST(authorId AS BLOB)) BETWEEN 17 AND 20
    AND INSTR(CAST(authorId AS BLOB), X'00') = 0 AND authorId NOT GLOB '*[^0-9]*'
    AND authorId NOT GLOB '0*' AND (LENGTH(authorId) < 20 OR authorId <= '18446744073709551615')
    AND COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') = 'false'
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
    AND COALESCE(JSON_TYPE(doc, '$.edited_timestamp'), 'null') IN ('null', 'text')
    AND LENGTH(CAST(COALESCE(editedTimestamp, '') AS BLOB)) <= 35
    AND INSTR(CAST(COALESCE(editedTimestamp, '') AS BLOB), X'00') = 0
)
SELECT CASE WHEN m.k IS NULL THEN 'absent' WHEN e.k IS NOT NULL THEN 'present' ELSE 'unproven' END AS state,
  e.authorId, e.content, e.editedTimestamp
FROM scope LEFT JOIN message m ON 1 = 1 LEFT JOIN eligible e ON e.k = m.k LIMIT 1
`;

function knownTimestamp(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 35) return false;
    const match = /^(\d{4})-(\d\d)-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/.exec(value);
    if (!match || !Number.isFinite(Date.parse(value))) return false;
    const [, year, month, day] = match;
    const localDate = new Date(Date.parse(year + "-" + month + "-" + day + "T00:00:00Z"));
    return Number.isFinite(localDate.getTime()) && localDate.getUTCDate() === Number(day);
}

export function createMessageLoggerCache(stores: MessageLogStores) {
    return async function readMessage(scope: MessageLogScope, id: string): Promise<Snapshot | undefined> {
        const args = logScopeArgs(scope);
        if (!args || !isSnowflake(id)) return;
        try {
            const rows = await stores.sql<Row>(snapshotSql, ...args, logCacheKey(scope.channelId, id), id);
            if (rows.length !== 1) return;
            const row = rows[0];
            if (row.state === "absent") return { state: "absent" };
            if (row.state !== "present" || !isSnowflake(row.authorId) || typeof row.content !== "string"
                || row.content.length > maxContentUnits || row.content.includes("||")
                || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Bidi_Control}\p{Surrogate}]/u.test(row.content)
                || (row.editedTimestamp !== null && !knownTimestamp(row.editedTimestamp))) return;
            return { state: "present", authorId: row.authorId, content: row.content, editedTimestamp: row.editedTimestamp };
        } catch { }
    };
}
