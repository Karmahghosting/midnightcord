/* SPDX-License-Identifier: GPL-3.0-or-later */

import {
    logCacheDocument, logCacheKey, logScopeArgs, nonVisibleLogMessageFlags,
    type MessageLogPlace, type MessageLogStores, verifiedLogChannel, verifiedPrivateLogChannel
} from "./message-log-cache-scope.mts";
import {
    cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, type CachedChannelPermissions, effectiveCachedPermissions
} from "./message-logger-library-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

export type DiscordBridgeMessage = { id: string; authorId: string; text: string; };
type ChannelContext = { type: 0 | 1 | 3; name: string | null; };
type DiscordBridgeSnapshot = { messages: DiscordBridgeMessage[]; channel?: ChannelContext; };
type Witness = CachedChannelPermissions & { fingerprint: unknown; };
type MessageRow = { verified: unknown; id: unknown; authorId: unknown; content: unknown; channelType?: unknown; channelName?: unknown; };

const maxMessages = 20;
const maxCandidateRows = 80;
const maxRecipients = 32;
const maxSourceLength = 4_096;
const maxSourceBytes = maxSourceLength * 4;
const maxPreviewLength = 240;
const maxChannelNameLength = 100;
const maxFingerprintLength = 128 * 1024;
const readPermissions = (1n << 10n) | (1n << 16n); // VIEW_CHANNEL and READ_MESSAGE_HISTORY
const hiddenChannel = 1 << 17;

// These are constant SQLite expressions over already bounded native cache documents.
function snowflake(expression: string) {
    return `TYPEOF(${expression}) = 'text' AND LENGTH(CAST(${expression} AS BLOB)) BETWEEN 17 AND 20
        AND ${expression} NOT GLOB '*[^0-9]*' AND ${expression} NOT GLOB '0*'
        AND INSTR(CAST(${expression} AS BLOB), X'00') = 0
        AND (LENGTH(${expression}) < 20 OR ${expression} <= '18446744073709551615')`;
}

function falseOrAbsent(document: string, fields: string[]) {
    return fields.map(field => `COALESCE(JSON_TYPE(${document}, '$.${field}'), 'null') IN ('null', 'false')`).join(" AND ");
}

const ordinaryChannel = falseOrAbsent("channel.doc", [
    "hidden", "nsfw", "is_message_request", "is_spam", "message_request", "spam", "request_pending"
]) + " AND COALESCE(JSON_TYPE(channel.doc, '$.message_request_timestamp'), 'null') = 'null'";

const guildWitness = verifiedLogChannel + cachePermissionSources + `, category AS (
    SELECT ${logCacheDocument} AS doc FROM channels
    WHERE k = ?5 || ':' || SUBSTR('00000000000000000000' || (SELECT JSON_EXTRACT(doc, '$.parent_id') FROM channel), -20)
        AND EXISTS (SELECT 1 FROM scope)
), permissions AS (
    SELECT ${cachedChannelPermissionFields}
    ${cachePermissionChannel}
        AND ${ordinaryChannel}
        AND (COALESCE(JSON_TYPE(channel.doc, '$.parent_id'), 'null') = 'null' OR EXISTS (
            SELECT 1 FROM category WHERE JSON_EXTRACT(category.doc, '$.id') = JSON_EXTRACT(channel.doc, '$.parent_id')
                AND (${snowflake("JSON_EXTRACT(category.doc, '$.id')")})
                AND (JSON_EXTRACT(category.doc, '$.guild_id') IS NULL OR JSON_EXTRACT(category.doc, '$.guild_id') = ?4)
                AND JSON_TYPE(category.doc, '$.type') = 'integer' AND JSON_EXTRACT(category.doc, '$.type') = 4
                AND ${falseOrAbsent("category.doc", ["nsfw", "hidden", "unavailable", "deleted", "redacted"])}
                AND COALESCE(JSON_TYPE(category.doc, '$.deleted_at'), 'null') = 'null'
                AND (JSON_TYPE(category.doc, '$.flags') IS NULL OR (JSON_TYPE(category.doc, '$.flags') = 'integer'
                    AND JSON_EXTRACT(category.doc, '$.flags') BETWEEN 0 AND 4294967295
                    AND (JSON_EXTRACT(category.doc, '$.flags') & ${hiddenChannel}) = 0))
        ))
        AND EXISTS (SELECT 1 FROM guild_doc
            WHERE ${falseOrAbsent("doc", ["nsfw", "properties.nsfw"])}
                AND (JSON_TYPE(doc, '$.nsfw_level') IS NULL OR JSON_EXTRACT(doc, '$.nsfw_level') IN (0, 2))
                AND (JSON_TYPE(doc, '$.properties.nsfw_level') IS NULL OR JSON_EXTRACT(doc, '$.properties.nsfw_level') IN (0, 2)))
), guild_witness AS (
    SELECT *, JSON_ARRAY(owner, memberRoles, count, guildRoles, overwrites) AS fingerprint FROM permissions
)`;

const guildPermissionSql = guildWitness + ` SELECT owner, memberRoles, count, guildRoles, overwrites, fingerprint FROM guild_witness LIMIT 1`;

const privateWitness = verifiedPrivateLogChannel + `, private_channel AS (
    SELECT JSON_EXTRACT(channel.doc, '$.type') AS kind,
        CASE WHEN JSON_TYPE(channel.doc, '$.recipients') = 'array'
            AND JSON_ARRAY_LENGTH(channel.doc, '$.recipients') BETWEEN 1 AND ${maxRecipients}
            THEN JSON_EXTRACT(channel.doc, '$.recipients') END AS recipients
    FROM scope CROSS JOIN channel WHERE ${ordinaryChannel}
), peers AS (
    SELECT JSON_EXTRACT(CASE WHEN peer.type = 'object' THEN peer.value END, '$.id') AS id
    FROM private_channel CROSS JOIN JSON_EACH(private_channel.recipients) AS peer
), admitted AS (
    SELECT kind FROM private_channel WHERE recipients IS NOT NULL
        AND (kind = 3 OR JSON_ARRAY_LENGTH(recipients) = 1)
        AND EXISTS (SELECT 1 FROM peers WHERE id <> ?1)
        AND NOT EXISTS (SELECT 1 FROM peers WHERE NOT (${snowflake("id")}))
        AND (SELECT COUNT(DISTINCT id) FROM peers) = JSON_ARRAY_LENGTH(recipients)
)`;

function messageSql(privateChannel: boolean, includeChannelContext = false) {
    const witness = privateChannel ? privateWitness : guildWitness + `, admitted AS (
        SELECT 0 AS kind FROM guild_witness WHERE fingerprint = ?7
    )`;
    const inScope = privateChannel
        ? `COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            AND (authorId = ?1 OR EXISTS (SELECT 1 FROM peers WHERE id = authorId))`
        : `(JSON_EXTRACT(doc, '$.guild_id') IS NULL OR JSON_EXTRACT(doc, '$.guild_id') = ?4)`;
    const lower = privateChannel ? "?5" : "?8";
    const upper = privateChannel ? "?6" : "?9";
    const context = includeChannelContext ? `, admitted.kind AS channelType,
        CASE WHEN admitted.kind IN (0, 3) AND JSON_TYPE(channel.doc, '$.name') = 'text'
            AND LENGTH(CAST(JSON_EXTRACT(channel.doc, '$.name') AS BLOB)) <= ${maxChannelNameLength * 4}
            THEN JSON_EXTRACT(channel.doc, '$.name') END AS channelName` : "";
    return witness + `, recent AS MATERIALIZED (
        SELECT k, ${logCacheDocument} AS doc FROM messages
        WHERE k >= ${lower} AND k < ${upper} AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*'
            AND EXISTS (SELECT 1 FROM admitted)
        ORDER BY k DESC LIMIT ${maxCandidateRows}
    ), matching AS (
        SELECT LTRIM(SUBSTR(k, 22), '0') AS id, JSON_EXTRACT(doc, '$.author.id') AS authorId,
            JSON_EXTRACT(doc, '$.content') AS content, doc, k
        FROM recent CROSS JOIN admitted
        WHERE JSON_EXTRACT(doc, '$.id') = id AND JSON_EXTRACT(doc, '$.channel_id') = ?3
            AND (JSON_TYPE(doc, '$.channel_type') IS NULL OR JSON_EXTRACT(doc, '$.channel_type') = admitted.kind)
            AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
            AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(doc, '$.message_request_timestamp'), 'null') = 'null'
            AND ${falseOrAbsent("doc", [
                "deleted", "redacted", "hidden", "unavailable", "ephemeral", "nsfw",
                "author.system", "is_spam", "spam", "is_message_request", "message_request", "request_pending"
            ])}
            AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
                AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295
                AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
            AND JSON_TYPE(doc, '$.content') = 'text' AND LENGTH(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB)) BETWEEN 1 AND ${maxSourceBytes}
            AND INSTR(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB), X'00') = 0
    ), eligible AS (
        SELECT id, authorId, content FROM matching
        WHERE ${snowflake("id")} AND ${snowflake("authorId")} AND ${inScope}
        ORDER BY k DESC LIMIT ${maxMessages}
    )
    SELECT 1 AS verified, NULL AS id, NULL AS authorId, NULL AS content${context}
    FROM admitted${includeChannelContext ? " CROSS JOIN channel" : ""}
    UNION ALL SELECT 0, id, authorId, content${includeChannelContext ? ", NULL, NULL" : ""} FROM eligible`;
}

const guildMessagesSql = messageSql(false);
const privateMessagesSql = messageSql(true);
const guildSnapshotSql = messageSql(false, true);
const privateSnapshotSql = messageSql(true, true);

const control = /[\p{Cc}\p{Cf}\p{Surrogate}\u2028\u2029]/gu;
const localCredential = /\b(?:mcdb1\.[a-f\d]{32}\.[a-f\d]{64}|(?:mcc1-|mc1\.|mct1\.|mct-link\.|mcl[12]\.)[a-z\d_-]{22,})/iu;
const sessionCredential = /\b(?:mfa\.[a-z\d_-]{16,}|[a-z\d_-]{20,30}\.[a-z\d_-]{5,8}\.[a-z\d_-]{20,}|Bearer\s+[a-z\d_-]{16,})/iu;
const linkLike = /\b[a-z][a-z\d+.-]*:\S|\/\/\S|[\p{L}\p{M}\p{N}-][.\u3002\uff61][\p{L}\p{M}\p{N}-]{2}|\b(?:\d{1,3}\.){3}\d{1,3}\b|\[[a-f\d]*:[a-f\d:.]+\]/iu;

function hasSecrets(text: string) {
    const secrets = inspectSecretText(text);
    return secrets === "tooLong" || secrets.length > 0 || localCredential.test(text) || sessionCredential.test(text);
}

function safeText(value: unknown, limit = maxPreviewLength) {
    if (typeof value !== "string" || value.length > maxSourceLength) return;
    const folded = value.normalize("NFKC");
    const compact = folded.replace(control, "");
    const text = folded.replace(control, " ").replace(/\s+/gu, " ").trim();
    if (!text) return;
    if (compact.includes("||") || text.includes("||")) return "[spoiler masqué]";
    if (hasSecrets(text) || hasSecrets(compact)) return "[donnée sensible masquée]";
    const routes = compact.replace(/%25/giu, "%").replace(/\\\//gu, "/")
        .replace(/%2f/giu, "/").replace(/%2e/giu, ".").replace(/%3a/giu, ":");
    if (linkLike.test(text) || linkLike.test(routes) || /\/(?:ephemeral-)?attachments\//iu.test(routes)) return "[lien masqué]";
    const preview = text.replace(/<[@#][!&]?[1-9]\d{16,19}>/gu, "[mention masquée]");
    if (preview.length <= limit) return preview;
    return preview.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

export async function readDiscordBridgeSnapshot(
    stores: MessageLogStores, scope: MessageLogPlace, includeChannelContext = false
): Promise<DiscordBridgeSnapshot | undefined> {
    const args = logScopeArgs(scope, true);
    if (!args) return;
    const prefix = scope.channelId.padStart(20, "0");
    try {
        let rows: MessageRow[];
        if (scope.guildId === null) {
            rows = await stores.sql<MessageRow>(includeChannelContext ? privateSnapshotSql : privateMessagesSql,
                ...args, prefix + ":", prefix + ";");
        } else {
            const guild = { ...scope, guildId: scope.guildId };
            const membership = [guild.guildId.padStart(20, "0"), logCacheKey(guild.guildId, guild.accountId)];
            const witnesses = await stores.sql<Witness>(guildPermissionSql, ...args, ...membership);
            if (witnesses.length !== 1) return;
            const witness = witnesses[0];
            const permissions = effectiveCachedPermissions(guild, witness);
            if (permissions === undefined || (permissions & readPermissions) !== readPermissions
                || typeof witness.fingerprint !== "string" || witness.fingerprint.length > maxFingerprintLength) return;
            rows = await stores.sql<MessageRow>(includeChannelContext ? guildSnapshotSql : guildMessagesSql,
                ...args, ...membership, witness.fingerprint, prefix + ":", prefix + ";");
        }
        const [proof, ...messages] = rows;
        if (proof?.verified !== 1 || proof.id !== null || proof.authorId !== null || proof.content !== null || messages.length > maxMessages) return;
        let channel: ChannelContext | undefined;
        if (includeChannelContext) {
            const type = proof.channelType;
            if (type !== 0 && type !== 1 && type !== 3 || (scope.guildId === null) === (type === 0)) return;
            channel = { type, name: type === 1 ? null : safeText(proof.channelName, maxChannelNameLength) ?? null };
        }
        const result: DiscordBridgeMessage[] = [];
        const seen = new Set<string>();
        for (const { verified, id, authorId, content } of messages) {
            if (verified !== 0 || !isSnowflake(id) || !isSnowflake(authorId) || seen.has(id)) return;
            seen.add(id);
            const text = safeText(content);
            if (text) result.push({ id, authorId, text });
        }
        result.sort((left, right) => right.id.length - left.id.length
            || (left.id === right.id ? 0 : left.id < right.id ? 1 : -1));
        return { messages: result, ...(channel && { channel }) };
    } catch { }
}

export async function readDiscordBridgeMessages(stores: MessageLogStores, scope: MessageLogPlace): Promise<DiscordBridgeMessage[] | undefined> {
    return (await readDiscordBridgeSnapshot(stores, scope))?.messages;
}
