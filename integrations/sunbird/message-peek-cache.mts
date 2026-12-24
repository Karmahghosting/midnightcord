/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, type MessageLogStores, nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Row = {
    owner: unknown; channel: unknown; message: unknown; kind: unknown; conversation: unknown;
    author: unknown; authorName: unknown; body: unknown; voice: unknown; attachments: unknown; sticker: unknown;
};

export type MessagePeek = { name: string; author: string; preview: string; at: number; };
const maxPrivateRows = 512;
const maxPreviews = 25;
const maxBody = 4_096;
const hiddenChannel = 1 << 17;
const discordEpoch = 1420070400000;
const sensitive = /\b(?:mcc1-|mc1\.|mct1\.|mct-link\.|mcl[12]\.)[a-z\d_-]{22,}/iu;
const unsafe = /[\p{Cc}\p{Cf}\p{Surrogate}\u2028\u2029]/gu;
const url = /\b[a-z][a-z\d+.-]*:\/\/\S+|\bwww\.\S+/giu;
const gif = /^https:\/\/(?:[a-z0-9-]+\.)?(?:tenor\.com|giphy\.com|klipy\.com)\/[^\s]+$/iu;

// Select bounded private-channel keys, then each channel's exact cached last message.
// The scan never substitutes a stale earlier message when that row is missing or hidden.
export type PeekTarget = { kind: "channel" | "user"; id: string; };
const previewQuery = (target?: PeekTarget) => `
WITH owner AS (
    SELECT JSON_EXTRACT(${logCacheDocument}, '$.id') AS id FROM meta WHERE k = 'me' AND id = ?1
), private_channels AS MATERIALIZED (
    SELECT SUBSTR(k, 22) AS padded, ${logCacheDocument} AS doc FROM channels
    WHERE k >= '00000000000000000000:' AND k < '00000000000000000000;'
        ${target?.kind === "channel" ? "AND k = ?3" : ""}
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*' AND EXISTS (SELECT 1 FROM owner)
    ORDER BY k DESC LIMIT ${maxPrivateRows}
), candidates AS (
    SELECT padded, LTRIM(padded, '0') AS id, doc, JSON_EXTRACT(doc, '$.type') AS kind,
        JSON_EXTRACT(doc, '$.last_message_id') AS last,
        CASE WHEN JSON_TYPE(doc, '$.recipients') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.recipients') BETWEEN 1 AND 32
            THEN JSON_EXTRACT(doc, '$.recipients') END AS recipients
    FROM private_channels
    WHERE JSON_EXTRACT(doc, '$.id') = LTRIM(padded, '0')
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (1, 3)
        AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.parent_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.is_message_request'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.is_spam'), 'null') IN ('null', 'false')
        AND (?2 = 'all' OR JSON_TYPE(doc, '$.muted') = 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${hiddenChannel}) = 0))
), sorted AS (
    SELECT * FROM candidates WHERE recipients IS NOT NULL AND (kind = 3 OR JSON_ARRAY_LENGTH(recipients) = 1)
        ${target?.kind === "user" ? "AND kind = 1 AND JSON_EXTRACT(recipients, '$[0].id') = ?3" : ""}
        AND (kind <> 1 OR JSON_EXTRACT(recipients, '$[0].id') <> ?1)
        AND NOT EXISTS (
            SELECT 1 FROM (
                SELECT JSON_EXTRACT(CASE WHEN peer.type = 'object' THEN peer.value END, '$.id') AS peer_id
                FROM JSON_EACH(candidates.recipients) AS peer
            ) WHERE TYPEOF(peer_id) <> 'text' OR LENGTH(peer_id) NOT BETWEEN 17 AND 20 OR peer_id GLOB '*[^0-9]*'
                OR SUBSTR(peer_id, 1, 1) = '0' OR INSTR(CAST(peer_id AS BLOB), X'00') <> 0
                OR (LENGTH(peer_id) = 20 AND peer_id > '18446744073709551615')
        )
        AND TYPEOF(last) = 'text' AND LENGTH(last) BETWEEN 17 AND 20 AND last NOT GLOB '*[^0-9]*' AND SUBSTR(last, 1, 1) <> '0'
        AND INSTR(CAST(last AS BLOB), X'00') = 0 AND (LENGTH(last) < 20 OR last <= '18446744073709551615')
    ORDER BY LENGTH(last) DESC, last DESC, id LIMIT ${maxPreviews}
), newest AS (
    SELECT dm.id, dm.last, dm.kind, dm.recipients, dm.doc AS channel,
        CASE WHEN LENGTH(CAST(messages.v AS BLOB)) <= 262144 AND JSON_VALID(CAST(messages.v AS TEXT))
            THEN CAST(messages.v AS TEXT) END AS doc
    FROM sorted AS dm JOIN messages ON messages.k = dm.padded || ':' || SUBSTR('00000000000000000000' || dm.last, -20)
), matched AS (
    SELECT newest.*, JSON_EXTRACT(doc, '$.author.id') AS author
    FROM newest
    WHERE JSON_EXTRACT(doc, '$.id') = last AND JSON_EXTRACT(doc, '$.channel_id') = id
        AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.ephemeral'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
), visible AS (
    SELECT NULL AS owner, id AS channel, last AS message, kind,
        CASE WHEN kind = 3 THEN SUBSTR(JSON_EXTRACT(channel, '$.name'), 1, 120)
            ELSE SUBSTR(COALESCE(JSON_EXTRACT(recipients, '$[0].global_name'), JSON_EXTRACT(recipients, '$[0].username')), 1, 120) END AS conversation,
        author, SUBSTR(COALESCE(JSON_EXTRACT(doc, '$.author.global_name'), JSON_EXTRACT(doc, '$.author.username')), 1, 120) AS authorName,
        CASE WHEN JSON_TYPE(doc, '$.content') = 'text' AND LENGTH(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB)) <= ${maxBody * 4}
            THEN JSON_EXTRACT(doc, '$.content') END AS body,
        COALESCE((JSON_EXTRACT(doc, '$.flags') & 8192) <> 0, 0) AS voice,
        CASE WHEN JSON_TYPE(doc, '$.attachments') = 'array' THEN MIN(JSON_ARRAY_LENGTH(doc, '$.attachments'), 10) ELSE 0 END AS attachments,
        CASE WHEN JSON_TYPE(doc, '$.sticker_items') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.sticker_items') > 0 THEN 1 ELSE 0 END AS sticker
    FROM matched WHERE author = ?1 OR EXISTS (SELECT 1 FROM JSON_EACH(matched.recipients) AS peer
        WHERE JSON_EXTRACT(CASE WHEN peer.type = 'object' THEN peer.value END, '$.id') = matched.author)
    ORDER BY LENGTH(last) DESC, last DESC, id
)
SELECT id AS owner, NULL AS channel, NULL AS message, NULL AS kind, NULL AS conversation, NULL AS author,
    NULL AS authorName, NULL AS body, NULL AS voice, NULL AS attachments, NULL AS sticker FROM owner
UNION ALL SELECT owner, channel, message, kind, conversation, author, authorName, body, voice, attachments, sticker FROM visible;`;

function sanitize(value: unknown, limit: number) {
    if (typeof value !== "string" || value.length > maxBody) return "";
    const text = value.normalize("NFKC").replace(unsafe, " ");
    const findings = inspectSecretText(text);
    if (findings === "tooLong" || findings.length || sensitive.test(text)) return "[contenu masqué]";
    const safe = text.replace(/\|\|[\s\S]*?(?:\|\||$)/gu, "[spoiler]")
        .replace(url, "[lien]").replace(/<[@#][!&]?[0-9]{17,20}>/gu, "[mention]").replace(/\s+/gu, " ").trim();
    return safe.length <= limit ? safe : safe.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

function preview(row: Row) {
    if (typeof row.body === "string" && row.body.length <= maxBody && gif.test(row.body.trim())) return "GIF";
    const text = sanitize(row.body, 120);
    if (text) return text;
    if (row.voice === 1) return "Message vocal";
    if (typeof row.attachments === "number" && Number.isSafeInteger(row.attachments) && row.attachments >= 1 && row.attachments <= 10)
        return row.attachments === 1 ? "Une pièce jointe" : `${row.attachments} pièces jointes`;
    if (row.sticker === 1) return "Sticker";
    return "";
}

export async function readMessagePeeks(stores: MessageLogStores, accountId: string, hideMuted: boolean, target?: PeekTarget) {
    if (!isSnowflake(accountId) || (target && (!isSnowflake(target.id) || !["channel", "user"].includes(target.kind)))) return;
    const filter = target ? [target.kind === "channel" ? "00000000000000000000:" + target.id.padStart(20, "0") : target.id] : [];
    const rows = await stores.sql<Row>(previewQuery(target), accountId, hideMuted ? "unmuted" : "all", ...filter);
    if (!Array.isArray(rows) || rows[0]?.owner !== accountId || rows[0].channel !== null || rows.length > maxPreviews + 1) return;
    const result: MessagePeek[] = [];
    for (const row of rows.slice(1)) {
        if (row.owner !== null || !isSnowflake(row.channel) || !isSnowflake(row.message) || !isSnowflake(row.author)
            || (row.kind !== 1 && row.kind !== 3)) continue;
        if (target?.kind === "channel" && row.channel !== target.id) continue;
        if (target?.kind === "user" && (row.kind !== 1 || (row.author !== accountId && row.author !== target.id))) continue;
        const content = preview(row);
        if (!content) continue;
        result.push({
            name: sanitize(row.conversation, 60) || (row.kind === 3 ? "Groupe privé" : "Message privé"),
            author: row.author === accountId ? "Toi" : sanitize(row.authorName, 45) || "Compte Discord",
            preview: content,
            at: Number(BigInt(row.message) >> 22n) + discordEpoch
        });
    }
    return result;
}
