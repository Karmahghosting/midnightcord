/* SPDX-License-Identifier: GPL-3.0-or-later */

import { applyChannelOverwrites, type ChannelOverwrite } from "./discord-channel-permissions.mts";
import {
    logCacheDocument, logCacheKey, logScopeArgs, verifiedLogChannel, verifiedPrivateLogChannel,
    type MessageLogPlace, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import type { MessageLogAuthorName } from "./message-logger-page.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

export type CachedChannelPermissions = { owner: unknown; memberRoles: unknown; count: unknown; guildRoles: unknown; overwrites: unknown; };
type Row = CachedChannelPermissions & { channelName: unknown; guildName: unknown; authors?: unknown; };
type CachedAuthorNames = { id?: unknown; username?: unknown; displayName?: unknown; displayNameType?: unknown; };
type PrivateLogOrigin = { kind: "direct"; peerId: string; name: string; } | { kind: "group"; name: string; };
export type MessageLogLocation = {
    label: string; channelName?: string; guildName?: string; authorNames?: ReadonlyMap<string, MessageLogAuthorName>;
    privateOrigin?: PrivateLogOrigin;
};

export function sameMessageLogAuthorNames(left: MessageLogLocation["authorNames"], right: MessageLogLocation["authorNames"]) {
    if (!left || !right) return left === right;
    if (left.size !== right.size) return false;
    for (const [id, name] of left) {
        const current = right.get(id);
        if (!current || current.username !== name.username || current.displayName !== name.displayName || current.complete !== name.complete) return false;
    }
    return true;
}

const maxAuthors = 80;
const maxRoles = 250;
const maxOverwrites = 256;
const allArchivePermissions = (1n << 10n) | (1n << 16n); // VIEW_CHANNEL and READ_MESSAGE_HISTORY
const administrator = 1n << 3n;
const permissionDecimal = /^(?:0|[1-9]\d{0,38})(?![\s\S])/u;

export function cachePermissionSourcesFor(memberSlot: "?1" | "?7") {
    return `, guild_doc AS (
    SELECT ${logCacheDocument} AS doc FROM guilds WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), member_doc AS (
    SELECT ${logCacheDocument} AS doc FROM members WHERE k = ?6 AND EXISTS (SELECT 1 FROM scope)
), membership AS (
    SELECT JSON_EXTRACT(doc, '$.roles') AS roles FROM member_doc
    WHERE COALESCE(JSON_EXTRACT(doc, '$.user_id'), JSON_EXTRACT(doc, '$.user.id')) = ${memberSlot}
        AND COALESCE(JSON_EXTRACT(doc, '$.user_id'), ${memberSlot}) = ${memberSlot}
        AND COALESCE(JSON_EXTRACT(doc, '$.user.id'), ${memberSlot}) = ${memberSlot}
        AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.pending'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND JSON_TYPE(doc, '$.roles') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.roles') <= ${maxRoles}
), guild_data AS (
    SELECT COALESCE(JSON_EXTRACT(doc, '$.properties.owner_id'), JSON_EXTRACT(doc, '$.owner_id')) AS owner,
        CASE WHEN JSON_TYPE(doc, '$.properties.name') = 'text' THEN JSON_EXTRACT(doc, '$.properties.name')
            WHEN JSON_TYPE(doc, '$.name') = 'text' THEN JSON_EXTRACT(doc, '$.name') END AS name,
        CASE WHEN JSON_TYPE(doc, '$.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.roles')
            WHEN JSON_TYPE(doc, '$.properties.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.properties.roles') END AS roles
    FROM guild_doc
    WHERE COALESCE(JSON_EXTRACT(doc, '$.properties.id'), JSON_EXTRACT(doc, '$.id')) = ?4
        AND COALESCE(JSON_EXTRACT(doc, '$.properties.id'), ?4) = ?4 AND COALESCE(JSON_EXTRACT(doc, '$.id'), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.properties.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_EXTRACT(doc, '$.properties.owner_id'), JSON_EXTRACT(doc, '$.owner_id')) =
            COALESCE(JSON_EXTRACT(doc, '$.owner_id'), JSON_EXTRACT(doc, '$.properties.owner_id'))
), role_data AS (
    SELECT CASE WHEN item.type = 'object' THEN item.value END AS doc
    FROM guild_data CROSS JOIN JSON_EACH(guild_data.roles) AS item LIMIT 513
), assigned AS (
    SELECT ?4 AS id
    UNION ALL SELECT CAST(item.value AS TEXT) FROM membership CROSS JOIN JSON_EACH(membership.roles) AS item
        WHERE item.type IN ('text', 'integer')
), role_projection AS (
    SELECT CAST(JSON_EXTRACT(role_data.doc, '$.id') AS TEXT) AS id,
        CASE WHEN JSON_TYPE(role_data.doc, '$.permissions') IN ('text', 'integer')
            THEN CAST(JSON_EXTRACT(role_data.doc, '$.permissions') AS TEXT) END AS permissions
    FROM role_data WHERE id IN (SELECT id FROM assigned)
)
`;
}

export const cachePermissionSources = cachePermissionSourcesFor("?1");

export const cachedChannelPermissionFields = `guild_data.owner AS owner,
    (SELECT JSON_GROUP_ARRAY(id) FROM assigned) AS memberRoles, JSON_ARRAY_LENGTH(membership.roles) + 1 AS count,
    CASE WHEN (SELECT COUNT(*) FROM role_data) < 513 THEN
        (SELECT JSON_GROUP_ARRAY(JSON_OBJECT('id', id, 'permissions', permissions)) FROM role_projection) END AS guildRoles,
    CASE WHEN JSON_TYPE(channel.doc, '$.permission_overwrites') = 'array'
        AND JSON_ARRAY_LENGTH(channel.doc, '$.permission_overwrites') <= ${maxOverwrites}
        THEN JSON_EXTRACT(channel.doc, '$.permission_overwrites') END AS overwrites`;

export const cachePermissionChannel = `FROM scope CROSS JOIN channel CROSS JOIN guild_data CROSS JOIN membership
WHERE COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'null') IN ('null', 'false')`;

const archivedChannelColumns = `guild_data.name AS guildName,
    CASE WHEN JSON_TYPE(channel.doc, '$.name') = 'text' THEN JSON_EXTRACT(channel.doc, '$.name') END AS channelName,
    ${cachedChannelPermissionFields}`;
const archivedChannelSql = verifiedLogChannel + cachePermissionSources + `
SELECT ${archivedChannelColumns} ${cachePermissionChannel} LIMIT 1`;
const archivedAuthorsSql = verifiedLogChannel + cachePermissionSources + `, requested_authors AS (
    SELECT value AS id FROM JSON_EACH(?7)
), author_docs AS (
    SELECT requested_authors.id, ${logCacheDocument} AS doc FROM requested_authors
    JOIN users ON users.k = SUBSTR('00000000000000000000' || requested_authors.id, -20)
    WHERE EXISTS (SELECT 1 FROM scope)
), author_names AS (
    SELECT id,
        CASE WHEN JSON_TYPE(doc, '$.username') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.username')) <= 128
            THEN JSON_EXTRACT(doc, '$.username') END AS username,
        CASE WHEN JSON_TYPE(doc, '$.global_name') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.global_name')) <= 128
            THEN JSON_EXTRACT(doc, '$.global_name') END AS displayName,
        JSON_TYPE(doc, '$.global_name') AS displayNameType
    FROM author_docs
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
)
SELECT ${archivedChannelColumns},
    (SELECT JSON_GROUP_ARRAY(JSON_OBJECT('id', id, 'username', username, 'displayName', displayName,
        'displayNameType', displayNameType)) FROM author_names) AS authors
${cachePermissionChannel} LIMIT 1`;

function bits(value: unknown) {
    if (typeof value === "string" && permissionDecimal.test(value)) return BigInt(value);
}

function decodeList<T>(text: unknown, limit: number, maxText: number): T[] | undefined {
    if (typeof text !== "string" || text.length > maxText) return;
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.length <= limit) return parsed;
}

export function effectiveCachedPermissions(scope: MessageLogScope, row: CachedChannelPermissions) {
    if (!isSnowflake(row.owner)) return;
    if (row.owner === scope.accountId) return -1n;
    const assigned = decodeList<unknown>(row.memberRoles, maxRoles + 1, 8_000);
    const roles = decodeList<{ id?: unknown; permissions?: unknown; }>(row.guildRoles, maxRoles + 1, 25_000);
    if (!assigned?.includes(scope.guildId) || !assigned.every(isSnowflake) || !roles
        || assigned.length !== roles.length || row.count !== assigned.length) return;
    const eligible = new Set(assigned);
    if (eligible.size !== assigned.length) return;
    let base = 0n;
    for (const role of roles) {
        const permission = bits(role?.permissions);
        if (!isSnowflake(role?.id) || !eligible.delete(role.id) || permission === undefined) return;
        base |= permission;
    }
    if ((base & administrator) !== 0n) return -1n;

    const overwrites = decodeList<{ id?: unknown; type?: unknown; allow?: unknown; deny?: unknown; }>(row.overwrites, maxOverwrites, 36_000);
    if (!overwrites) return;
    const seen = new Set<string>();
    const checked: ChannelOverwrite[] = [];
    for (const item of overwrites) {
        const id = item?.id;
        if (!isSnowflake(id) || seen.has(id) || (item.type !== 0 && item.type !== 1)
            || (id === scope.guildId && item.type !== 0) || (id === scope.accountId && item.type !== 1)) return;
        seen.add(id);
        const allow = bits(item.allow), deny = bits(item.deny);
        if (allow === undefined || deny === undefined || (allow & deny) !== 0n) return;
        checked.push({ id, type: item.type, allow, deny });
    }
    return applyChannelOverwrites(base, scope.guildId, scope.accountId, new Set(assigned), checked);
}

function readVerifiedAuthorNames(value: unknown, authorIds: readonly string[]) {
    const names = new Map<string, MessageLogAuthorName>();
    const rows = decodeList<CachedAuthorNames>(value, maxAuthors, 144_000);
    if (!rows) return names;
    const expected = new Set(authorIds);
    for (const row of rows) {
        if (!isSnowflake(row?.id) || !expected.delete(row.id)) return new Map<string, MessageLogAuthorName>();
        const username = safeProfileName(row.username) ?? undefined;
        const displayName = safeProfileName(row.displayName) ?? undefined;
        if (username || displayName) names.set(row.id, {
            username, displayName,
            complete: username !== undefined && (displayName !== undefined || row.displayNameType === "null")
        });
    }
    return names;
}

export async function readMessageLogLibraryChannel(stores: MessageLogStores, scope: MessageLogScope, authorIds: readonly string[] = []): Promise<MessageLogLocation | undefined> {
    const args = logScopeArgs(scope);
    if (!args || authorIds.length > maxAuthors || !authorIds.every(isSnowflake)) return;
    try {
        const includeAuthors = authorIds.length > 0;
        const rows = await stores.sql<Row>(includeAuthors ? archivedAuthorsSql : archivedChannelSql, ...args,
            scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId),
            ...(includeAuthors ? [JSON.stringify(authorIds)] : []));
        const [row] = rows;
        const permissions = rows.length === 1 ? effectiveCachedPermissions(scope, row) : undefined;
        if (permissions !== undefined && (permissions & allArchivePermissions) === allArchivePermissions) {
            const channelName = safeProfileName(row.channelName) ?? undefined;
            const guildName = safeProfileName(row.guildName) ?? undefined;
            const label = [channelName ? "#" + channelName : "Salon " + scope.channelId, guildName].filter(Boolean).join(" · ");
            const authorNames = includeAuthors ? readVerifiedAuthorNames(row.authors, authorIds) : undefined;
            return { label, channelName, guildName, ...(authorNames && { authorNames }) };
        }
    } catch { }
}

const privateOriginSql = verifiedPrivateLogChannel + `
SELECT JSON_EXTRACT(channel.doc, '$.type') AS privateOriginType,
    CASE WHEN JSON_EXTRACT(channel.doc, '$.type') = 3 THEN JSON_EXTRACT(channel.doc, '$.name') END AS groupName,
    CASE WHEN JSON_EXTRACT(channel.doc, '$.type') = 1 AND JSON_TYPE(channel.doc, '$.recipients') = 'array'
        AND JSON_ARRAY_LENGTH(channel.doc, '$.recipients') = 1
        AND JSON_TYPE(channel.doc, '$.recipients[0].id') = 'text'
        AND JSON_EXTRACT(channel.doc, '$.recipients[0].id') <> ?1
        AND COALESCE(JSON_TYPE(channel.doc, '$.recipients[0].deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.recipients[0].deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(channel.doc, '$.recipients[0].redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.recipients[0].unavailable'), 'null') IN ('null', 'false')
        THEN JSON_OBJECT('id', JSON_EXTRACT(channel.doc, '$.recipients[0].id'),
            'global_name', JSON_EXTRACT(channel.doc, '$.recipients[0].global_name'),
            'username', JSON_EXTRACT(channel.doc, '$.recipients[0].username')) END AS peer
FROM scope CROSS JOIN channel
WHERE COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null', 'false')
LIMIT 1`;

export async function readMessageLogPrivateOrigin(stores: MessageLogStores, scope: MessageLogPlace): Promise<PrivateLogOrigin | undefined> {
    const args = scope.guildId === null && logScopeArgs(scope, true);
    if (!args) return;
    try {
        const rows = await stores.sql<{ privateOriginType: unknown; groupName: unknown; peer: unknown; }>(privateOriginSql, ...args);
        if (rows.length !== 1) return;
        const [row] = rows;
        if (row.privateOriginType === 3) {
            const name = safeProfileName(row.groupName);
            if (name) return { kind: "group", name };
        } else if (row.privateOriginType === 1 && typeof row.peer === "string" && row.peer.length <= 8_192) {
            const peer: { id?: unknown; global_name?: unknown; username?: unknown; } | null = JSON.parse(row.peer);
            if (!isSnowflake(peer?.id) || peer.id === scope.accountId) return;
            const name = safeProfileName(peer.global_name) ?? safeProfileName(peer.username);
            if (name) return { kind: "direct", peerId: peer.id, name };
        }
    } catch { }
}

export async function verifyMessageLogLibraryChannel(stores: MessageLogStores, scope: MessageLogScope) {
    return (await readMessageLogLibraryChannel(stores, scope))?.label;
}
