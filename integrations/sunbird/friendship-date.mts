/* SPDX-License-Identifier: GPL-3.0-or-later */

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
    AND (json_type(doc, '$.user') IS NULL OR (
        json_type(doc, '$.user') = 'object'
        AND json_type(doc, '$.user.id') = 'text' AND json_extract(doc, '$.user.id') = ?2
    ))
    AND json_type(doc, '$.since') = 'text' AND LENGTH(json_extract(doc, '$.since')) <= 32
    THEN json_extract(doc, '$.since') END AS since
FROM matching;`;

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