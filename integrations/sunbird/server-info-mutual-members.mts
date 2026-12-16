/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheKey, type MessageLogStores, verifiedLogChannel } from "./message-log-cache-scope.mts";
import {
    cachePermissionChannel, cachePermissionSources, type CachedChannelPermissions, cachedChannelPermissionFields,
    effectiveCachedPermissions
} from "./message-logger-library-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { account: string; guild: string; channel: string | null; };
export type MutualContact = { id: string; username?: string; displayName?: string; mutualGuilds: string[]; };

const memberLimit = 128;
const guildLimit = 32;
const pageLimit = 8;
const permissionSources = verifiedLogChannel + cachePermissionSources;
const permissionsSql = permissionSources + `
SELECT ${cachedChannelPermissionFields} ${cachePermissionChannel} LIMIT 1`;

function document(column: string, limit: number) {
    return `CASE WHEN LENGTH(CAST(${column} AS BLOB)) <= ${limit}
        AND JSON_VALID(CAST(${column} AS TEXT)) THEN CAST(${column} AS TEXT) END`;
}

function padded(id: string) {
    return `SUBSTR('00000000000000000000' || ${id}, -20)`;
}

function snowflake(id: string) {
    return `LENGTH(${id}) BETWEEN 17 AND 20 AND ${id} NOT GLOB '*[^0-9]*'
        AND (LENGTH(${id}) < 20 OR ${id} <= '18446744073709551615')`;
}

function present(doc: string) {
    return `COALESCE(JSON_TYPE(${doc}, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(${doc}, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(${doc}, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(${doc}, '$.unavailable'), 'null') IN ('null', 'false')`;
}

function guildExists(doc: string, id: string) {
    return `COALESCE(JSON_EXTRACT(${doc}, '$.id'), JSON_EXTRACT(${doc}, '$.properties.id')) = ${id}
        AND COALESCE(JSON_EXTRACT(${doc}, '$.id'), ${id}) = ${id}
        AND COALESCE(JSON_EXTRACT(${doc}, '$.properties.id'), ${id}) = ${id}
        AND COALESCE(JSON_TYPE(${doc}, '$.properties.unavailable'), 'null') IN ('null', 'false')
        AND ${present(doc)}`;
}

function memberExists(doc: string, id: string, guild: string) {
    return `JSON_EXTRACT(${doc}, '$.user_id') = ${id}
        AND (JSON_EXTRACT(${doc}, '$.user') IS NULL OR JSON_EXTRACT(${doc}, '$.user.id') = ${id})
        AND COALESCE(JSON_EXTRACT(${doc}, '$.guild_id'), ${guild}) = ${guild}
        AND COALESCE(JSON_TYPE(${doc}, '$.pending'), 'null') IN ('null', 'false')
        AND ${present(doc)}`;
}

const scopeSql = permissionSources + `
, mutual_scope AS (
    SELECT 1 FROM owner CROSS JOIN guild_doc AS origin CROSS JOIN member_doc AS self
    WHERE JSON_EXTRACT(owner.doc, '$.id') = ?1 AND ${present("owner.doc")}
        AND ${guildExists("origin.doc", "?4")} AND ${memberExists("self.doc", "?1", "?4")}
)`;

const discoverySql = `
, peer_sample AS MATERIALIZED (
    SELECT k FROM members
    WHERE k >= ?5 || ':' AND k < ?5 || ';' AND EXISTS (SELECT 1 FROM mutual_scope)
    ORDER BY k LIMIT ${memberLimit + 1}
), peers AS (
    SELECT LTRIM(SUBSTR(k, 22), '0') AS id, LENGTH(k) AS keyLength
    FROM peer_sample ORDER BY k LIMIT ${memberLimit}
), guild_sample AS MATERIALIZED (
    SELECT k FROM guilds WHERE k <> ?5 AND EXISTS (SELECT 1 FROM mutual_scope)
    ORDER BY k LIMIT ${guildLimit + 1}
), other_guilds AS (
    SELECT LTRIM(k, '0') AS id, LENGTH(k) AS keyLength FROM guild_sample ORDER BY k LIMIT ${guildLimit}
), pairs AS MATERIALIZED (
    SELECT peers.id, other_guilds.id AS guild FROM peers CROSS JOIN other_guilds
    WHERE peers.keyLength = 41 AND other_guilds.keyLength = 20 AND peers.id <> ?1 AND other_guilds.id <> ?4
        AND ${snowflake("peers.id")} AND ${snowflake("other_guilds.id")}
)`;

const exactPairsSql = `
, pairs AS MATERIALIZED (
    SELECT JSON_EXTRACT(value, '$[0]') AS id, JSON_EXTRACT(value, '$[1]') AS guild
    FROM JSON_EACH(?7) WHERE EXISTS (SELECT 1 FROM mutual_scope)
)`;

const verifiedPairsSql = `
, guild_witnesses AS (
    SELECT target.guild, ${document("guilds.v", 262_144)} AS doc, ${document("members.v", 16_384)} AS self
    FROM (SELECT DISTINCT guild FROM pairs) AS target
    JOIN guilds ON guilds.k = ${padded("target.guild")}
    JOIN members ON members.k = guilds.k || ':' || ${padded("?1")}
), accessible AS MATERIALIZED (
    SELECT guild FROM guild_witnesses WHERE ${guildExists("doc", "guild")} AND ${memberExists("self", "?1", "guild")}
), peer_witnesses AS (
    SELECT peers.id, ${document("members.v", 16_384)} AS doc
    FROM (SELECT DISTINCT id FROM pairs) AS peers JOIN members ON members.k = ?5 || ':' || ${padded("peers.id")}
), visible_peers AS MATERIALIZED (
    SELECT id FROM peer_witnesses WHERE ${memberExists("doc", "id", "?4")}
), other_memberships AS (
    SELECT pairs.id, pairs.guild, ${document("members.v", 16_384)} AS doc
    FROM pairs JOIN visible_peers USING (id) JOIN accessible USING (guild)
    JOIN members ON members.k = ${padded("pairs.guild")} || ':' || ${padded("pairs.id")}
), confirmed AS (
    SELECT id, guild FROM other_memberships WHERE ${memberExists("doc", "id", "guild")}
)`;

function name(field: "username" | "global_name") {
    return `CASE WHEN JSON_TYPE(doc, '$.${field}') = 'text' AND LENGTH(CAST(JSON_EXTRACT(doc, '$.${field}') AS BLOB)) <= 512
        THEN JSON_EXTRACT(doc, '$.${field}') END`;
}

const mutualMembersSql = scopeSql + discoverySql + verifiedPairsSql + `
, mutual AS (
    SELECT id, JSON_GROUP_ARRAY(guild) AS guilds FROM confirmed GROUP BY id
), profiles AS (
    SELECT mutual.id, mutual.guilds, ${document("users.v", 16_384)} AS doc
    FROM mutual LEFT JOIN users ON users.k = ${padded("mutual.id")}
), names AS (
    SELECT id, guilds, CASE WHEN JSON_EXTRACT(doc, '$.id') = id AND ${present("doc")} THEN doc END AS doc FROM profiles
)
SELECT 0 AS kind, NULL AS id, NULL AS username, NULL AS displayName, NULL AS guilds,
    (SELECT COUNT(*) FROM peer_sample) > ${memberLimit} OR (SELECT COUNT(*) FROM guild_sample) > ${guildLimit} AS bounded FROM mutual_scope
UNION ALL SELECT 1, id, ${name("username")}, ${name("global_name")}, guilds, NULL FROM names
ORDER BY kind, id`;

const validPageSql = scopeSql + exactPairsSql + verifiedPairsSql + `
SELECT ${cachedChannelPermissionFields}, (SELECT COUNT(*) FROM confirmed) AS confirmed
${cachePermissionChannel} AND EXISTS (SELECT 1 FROM mutual_scope) LIMIT 1`;

function channelArgs(account: string, guild: string, channel: string) {
    return [account, logCacheKey(guild, channel), channel, guild, guild.padStart(20, "0"), logCacheKey(guild, account)];
}

function canView(account: string, guild: string, channel: string, rows: CachedChannelPermissions[]) {
    const permissions = rows.length === 1
        ? effectiveCachedPermissions({ accountId: account, guildId: guild, channelId: channel }, rows[0])
        : undefined;
    return permissions !== undefined && (permissions & (1n << 10n)) !== 0n;
}

function readGuilds(value: unknown, origin: string) {
    if (typeof value !== "string" || value.length > guildLimit * 23 + 2) return;
    const guilds: unknown = JSON.parse(value);
    if (Array.isArray(guilds) && guilds.length > 0 && guilds.length <= guildLimit
        && guilds.every(id => isSnowflake(id) && id !== origin) && new Set(guilds).size === guilds.length) return guilds as string[];
}

export async function readMutualMembers(stores: MessageLogStores, { account, guild, channel }: Place, current: () => boolean) {
    if (!isSnowflake(channel)) return;
    const args = channelArgs(account, guild, channel);
    const permission = await stores.sql<CachedChannelPermissions>(permissionsSql, ...args);
    if (!current() || !canView(account, guild, channel, permission)) return;
    const rows = await stores.sql<{
        kind: unknown; id: unknown; username: unknown; displayName: unknown; guilds: unknown; bounded: unknown;
    }>(mutualMembersSql, ...args);
    const witness = rows[0];
    if (!current() || witness?.kind !== 0 || witness.id !== null || (witness.bounded !== 0 && witness.bounded !== 1)
        || rows.length > memberLimit + 1) return;
    const contacts: MutualContact[] = [];
    const known = new Set<string>();
    for (const row of rows.slice(1)) {
        const { id } = row;
        const mutualGuilds = readGuilds(row.guilds, guild);
        if (row.kind !== 1 || !isSnowflake(id) || id === account || known.has(id) || !mutualGuilds) return;
        known.add(id);
        contacts.push({ id, username: safeProfileName(row.username) ?? undefined,
            displayName: safeProfileName(row.displayName) ?? undefined, mutualGuilds });
    }
    return { contacts, bounded: witness.bounded === 1 };
}

export async function verifyMutualMembersPage(stores: MessageLogStores, { account, guild, channel }: Place, contacts: readonly MutualContact[],
    current: () => boolean) {
    if (!isSnowflake(channel) || contacts.length > pageLimit || !current()) return false;
    const pairs = contacts.flatMap(contact => contact.mutualGuilds.map(guild => [contact.id, guild]));
    const rows = await stores.sql<CachedChannelPermissions & { confirmed: number; }>(
        validPageSql, ...channelArgs(account, guild, channel), JSON.stringify(pairs));
    return current() && canView(account, guild, channel, rows) && rows[0].confirmed === pairs.length;
}
