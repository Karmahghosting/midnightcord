/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

export interface FriendshipDateStore {
    sql<Row>(query: string, ...args: string[]): Promise<Row[]>;
}

const discordEpoch = 1420070400000;
const timestamp = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/u;
const months = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];

// Phoenix exposes its per-account relationship rows as JSON. Return only the selected friend's date.
const friendDateSql = `
WITH account AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
        THEN json_extract(CAST(v AS TEXT), '$.id') END = ?1
), documents AS (
    SELECT CASE WHEN LENGTH(v) <= 8192 AND json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM relationships WHERE EXISTS (SELECT 1 FROM account)
), matching AS (
    SELECT doc FROM documents
    WHERE json_type(doc, '$.id') = 'text' AND json_extract(doc, '$.id') = ?2
    LIMIT 2
)
SELECT CASE WHEN json_type(doc, '$.type') = 'integer'
    AND json_extract(doc, '$.type') = 1
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (json_type(doc, '$.user') IS NULL OR (
        json_type(doc, '$.user') = 'object'
        AND json_type(doc, '$.user.id') = 'text' AND json_extract(doc, '$.user.id') = ?2
    ))
    AND json_type(doc, '$.since') = 'text' AND LENGTH(json_extract(doc, '$.since')) <= 32
    THEN json_extract(doc, '$.since') END AS since
FROM matching;`;

// Header decoration learns only whether each exact requested author is a friend.
const friendBadgesSql = (includeDate: boolean) => `
WITH owner AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE
        WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT))
        THEN JSON_EXTRACT(CAST(v AS TEXT), '$.id') END = ?1
), requested AS (
    SELECT value AS id FROM JSON_EACH(?2) WHERE EXISTS (SELECT 1 FROM owner)
), documents AS (
    SELECT requested.id, CASE WHEN LENGTH(CAST(r.v AS BLOB)) <= 8192 AND JSON_VALID(CAST(r.v AS TEXT))
        THEN CAST(r.v AS TEXT) END AS doc
    FROM requested JOIN relationships r ON r.k IN (requested.id, SUBSTR('00000000000000000000' || requested.id, -20))
), positive AS (
    SELECT id${includeDate ? `, MAX(CASE WHEN JSON_TYPE(doc, '$.since') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.since')) <= 32
        THEN JSON_EXTRACT(doc, '$.since') END) AS since` : ""} FROM documents GROUP BY id
    HAVING COUNT(*) = 1 AND MIN(CASE WHEN JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 1
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR (
            JSON_TYPE(doc, '$.user') = 'object'
            AND JSON_TYPE(doc, '$.user.id') = 'text' AND JSON_EXTRACT(doc, '$.user.id') = id
        ))
        THEN 1 ELSE 0 END) = 1
)
SELECT 1 AS owner, NULL AS id${includeDate ? ", NULL AS since" : ""} FROM owner
UNION ALL SELECT 0, id${includeDate ? ", since" : ""} FROM positive`;

export const maxFriendBadgeBatch = 16;

export async function readCachedFriends(store: FriendshipDateStore, account: string, users: readonly string[]) {
    return new Set((await readFriendBadgeDates(store, account, users)).keys());
}

// Date projection is reserved for the rank badge. Chat decorations only need a yes/no answer.
export async function readFriendBadgeDates(store: FriendshipDateStore, account: string, users: readonly string[], now?: () => number) {
    const friends = new Map<string, ReturnType<typeof readDate>>();
    const requested = new Set(users);
    if (!isSnowflake(account) || !users.length || users.length > maxFriendBadgeBatch || requested.size !== users.length
        || !users.every(user => isSnowflake(user) && user !== account)) return friends;
    try {
        const rows = await store.sql<{ owner?: unknown; id?: unknown; since?: unknown; }>(friendBadgesSql(!!now), account, JSON.stringify(users));
        if (rows[0]?.owner !== 1 || rows[0].id !== null || rows.length > users.length + 1) return friends;
        const time = now?.();
        for (const { owner, id, since } of rows.slice(1)) {
            if (owner !== 0 || !isSnowflake(id) || !requested.has(id) || friends.has(id)) {
                friends.clear();
                return friends;
            }
            friends.set(id, time === undefined ? undefined : readDate(since, time));
        }
    } catch { friends.clear(); }
    return friends;
}

function readDate(value: unknown, now: number) {
    if (typeof value !== "string" || value.length > 32 || !timestamp.test(value)) return;
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(5, 7));
    const day = Number(value.slice(8, 10));
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day > lastDay) return;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || !Number.isFinite(now) || ms < discordEpoch || ms > now) return;
    return { day, month, year, ms, observedAt: now };
}

export async function readFriendshipDate(store: FriendshipDateStore, account: string, user: string, now: () => number) {
    const rows = await store.sql<{ since?: unknown; }>(friendDateSql, account, user);
    return rows.length === 1 ? readDate(rows[0]?.since, now()) : undefined;
}

export function formatFriendshipDate({ day, month, year }: { day: number; month: number; year: number; }) {
    return "Amis depuis le " + day + " " + months[month - 1] + " " + year + ".";
}
