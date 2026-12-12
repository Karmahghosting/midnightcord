/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Row = { owner: unknown; id: unknown; kind: unknown; name: unknown; last: unknown; };
type PrivateConversation = { name: string; last: string; };
const maxConversations = 50;
const unsafeName = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;

// The caller supplies the foreground DM or conversations already saved for this account.
// Indexed zero-guild keys ensure this query does not scan all private channels.
const requestedDmsSql = `
WITH owner AS (
    SELECT CAST(JSON_EXTRACT(${logCacheDocument}, '$.id') AS TEXT) AS id FROM meta WHERE k = 'me' AND id = ?1
), requested AS (
    SELECT value AS id FROM JSON_EACH(?2) WHERE type = 'text'
), cache AS MATERIALIZED (
    SELECT requested.id, ${logCacheDocument} AS doc
    FROM requested JOIN channels ON channels.k = '00000000000000000000:' || SUBSTR('00000000000000000000' || requested.id, -20)
    WHERE EXISTS (SELECT 1 FROM owner)
), private_channels AS (
    SELECT id, JSON_EXTRACT(doc, '$.type') AS kind,
        CASE WHEN JSON_EXTRACT(doc, '$.type') = 1 THEN COALESCE(
            JSON_EXTRACT(doc, '$.recipients[0].global_name'), JSON_EXTRACT(doc, '$.recipients[0].username'))
            ELSE JSON_EXTRACT(doc, '$.name') END AS name,
        CAST(JSON_EXTRACT(doc, '$.last_message_id') AS TEXT) AS last
    FROM cache
    WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = id
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (1, 3)
        AND JSON_EXTRACT(doc, '$.guild_id') IS NULL
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
)
SELECT id AS owner, NULL AS id, NULL AS kind, NULL AS name, NULL AS last FROM owner
UNION ALL SELECT NULL, id, kind, CASE WHEN typeof(name) = 'text' AND LENGTH(CAST(name AS BLOB)) <= 400 THEN name END, last FROM private_channels`;

function label(id: string, kind: number, raw: unknown) {
    if (typeof raw === "string" && raw.length <= 100 && !unsafeName.test(raw)) {
        const name = raw.trim();
        if (name && !/\b(?:mcc1-|mc1\.|mct1\.|mct-link\.)[A-Za-z0-9_-]{22,}\b/u.test(name)
            && !inspectSecretText(name).length) return name;
    }
    return (kind === 3 ? "Groupe privé" : "Message privé") + " · " + id.slice(-6);
}

export async function readPrivateConversations(stores: MessageLogStores, account: string, ids: string[]) {
    const expected = new Set(ids);
    if (!isSnowflake(account) || ids.length > maxConversations || expected.size !== ids.length || !ids.every(isSnowflake)) throw new Error();
    const rows = await stores.sql<Row>(requestedDmsSql, account, JSON.stringify(ids));
    if (!Array.isArray(rows) || rows[0]?.owner !== account || rows[0].id !== null || rows.length > ids.length + 1) throw new Error();
    const entries = new Map<string, PrivateConversation>();
    for (const row of rows.slice(1)) {
        if (row.owner !== null || !isSnowflake(row.id) || !expected.delete(row.id) || (row.kind !== 1 && row.kind !== 3)) throw new Error();
        entries.set(row.id, { name: label(row.id, row.kind, row.name), last: isSnowflake(row.last) ? row.last : "" });
    }
    return entries;
}
