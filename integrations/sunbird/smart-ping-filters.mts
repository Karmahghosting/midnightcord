/*
 * Midnightcord port of SmartPingFilters for Sunbird's own alerts.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { readableKeywordText } from "./keyword-notify-rules.mts";
import {
    logCacheDocument, logCacheKey, logScopeArgs, type MessageLogPlace, type MessageLogStores, nonVisibleLogMessageFlags,
    verifiedLogChannel, verifiedPrivateLogChannel
} from "./message-log-cache-scope.mts";
import { type CachedChannelPermissions, cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, effectiveCachedPermissions } from "./message-logger-library-cache.mts";
import { isSnowflake, parseReplyMentionIds } from "./portable-settings.mjs";
import { isPortableSmartPingKeywords, parseSmartPingKeywords } from "./smart-ping-rules.mjs";
import type { PrivateNotificationFilter } from "./private-notifications.mts";

export type SuppressMentionAlert = (scope: MessageLogPlace, messageId: string, authorId: string, channelKind?: unknown) => boolean | Promise<boolean>;
type Settings = {
    readonly smartPingFiltersEnabled: boolean;
    readonly smartPingFiltersBlockedKeywords: string;
    readonly smartPingFiltersBlockedUsers: string;
    readonly smartPingFiltersBlockEveryone: boolean;
};
type Setting = { title: string; description?: string; onChange(): void; } & ({ type: "switch"; default: boolean; } | { type: "text"; default: string; });
type Candidate = { general: unknown; content: unknown; };
export type SmartPingPreferences = { enabled?: boolean; blockedKeywords?: string; blockedUsers?: string; blockEveryone?: boolean; };
type Rules = { keywords: Set<string>; users: Set<string>; general: boolean; };

interface Host {
    settings: { define(schema: Record<keyof Settings, Setting>): Settings; };
    stores?: MessageLogStores;
    ui: { currentPlace?(): { currentUserId?: string | null; }; };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Filtres de mentions";
const maxChecks = 12;
const maxSource = 4_096;
const viewChannel = 1n << 10n;
const hiddenOrSilent = nonVisibleLogMessageFlags | (1 << 12);

const messageSource = `, exact_message AS (
    SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?7 AND EXISTS (SELECT 1 FROM scope)
), matched_message AS (
    SELECT message.doc AS doc, JSON_TYPE(message.doc, '$.mention_everyone') = 'true' AS general
    FROM exact_message AS message CROSS JOIN channel
    WHERE JSON_EXTRACT(message.doc, '$.id') = ?8 AND JSON_EXTRACT(message.doc, '$.author.id') = ?9
        AND JSON_EXTRACT(message.doc, '$.channel_id') = ?3 AND COALESCE(JSON_EXTRACT(message.doc, '$.guild_id'), ?4) = ?4
        AND JSON_TYPE(message.doc, '$.type') = 'integer' AND JSON_EXTRACT(message.doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(message.doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(message.doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(message.doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.is_message_request'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.is_spam'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(message.doc, '$.flags') IS NULL OR (JSON_TYPE(message.doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(message.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(message.doc, '$.flags') & ${hiddenOrSilent}) = 0))
)`;

const directMention = `EXISTS (
    SELECT 1 FROM JSON_EACH(CASE WHEN JSON_TYPE(doc, '$.mentions') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.mentions') <= 100
        THEN JSON_EXTRACT(doc, '$.mentions') END) AS mention
    WHERE JSON_EXTRACT(CASE WHEN mention.type = 'object' THEN mention.value END, '$.id') = ?1
)`;

const assignedRoleMention = `EXISTS (
    SELECT 1 FROM JSON_EACH(CASE WHEN JSON_TYPE(doc, '$.mention_roles') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.mention_roles') <= 100
        THEN JSON_EXTRACT(doc, '$.mention_roles') END) AS mention
    WHERE mention.type = 'text' AND mention.value <> ?4 AND mention.value IN (SELECT id FROM role_projection)
)`;

const contentProjection = `CASE WHEN ?10 = 'keywords' AND JSON_TYPE(doc, '$.content') = 'text'
    AND LENGTH(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB)) <= ${maxSource * 4} THEN JSON_EXTRACT(doc, '$.content') END`;

const guildQuery = verifiedLogChannel + cachePermissionSources + messageSource + `, mention AS (
    SELECT COALESCE(general, 0) AS general, ${contentProjection} AS content FROM matched_message
    WHERE general = 1 OR ${directMention} OR ${assignedRoleMention}
)
SELECT ${cachedChannelPermissionFields}, (SELECT general FROM mention) AS general, (SELECT content FROM mention) AS content
${cachePermissionChannel} AND EXISTS (SELECT 1 FROM mention) LIMIT 1`;

const privateQuery = verifiedPrivateLogChannel + messageSource + `
SELECT CASE WHEN (SELECT JSON_EXTRACT(doc, '$.type') FROM channel) = 3 THEN COALESCE(general, 0) ELSE 0 END AS general,
    ${contentProjection} AS content FROM matched_message
WHERE ?5 = '' AND ?6 = '' AND (${directMention} OR (general = 1 AND (SELECT JSON_EXTRACT(doc, '$.type') FROM channel) = 3)) LIMIT 1`;

export function registerSmartPingFilters(host: Host, defaults: SmartPingPreferences = {}) {
    const { ui, stores } = host;
    if (typeof ui.currentPlace !== "function" || typeof stores?.sql !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const sql = stores.sql.bind(stores);
    const pending = new Map<string, Promise<boolean>>();
    let active = true;
    let generation = 0;
    let expectedAccount: string | null | undefined;
    let config: Rules | undefined;
    const defaultUsers = defaults.blockedUsers ?? "";

    const settings = host.settings.define({
        smartPingFiltersEnabled: {
            type: "switch", title: "Filtrer les alertes de mentions Midnightcord", default: defaults.enabled === true, onChange: invalidate
        },
        smartPingFiltersBlockedKeywords: {
            type: "text", title: "Mots ou expressions à ignorer dans les mentions", description: "Sépare les mots par des virgules.",
            default: isPortableSmartPingKeywords(defaults.blockedKeywords) ? defaults.blockedKeywords : "", onChange: invalidate
        },
        smartPingFiltersBlockedUsers: {
            type: "text", title: "Identifiants Discord dont les mentions seront ignorées", description: "Sépare les identifiants par des virgules.",
            default: parseReplyMentionIds(defaultUsers) ? defaultUsers : "", onChange: invalidate
        },
        smartPingFiltersBlockEveryone: {
            type: "switch", title: "Ignorer les mentions @everyone et @here", default: defaults.blockEveryone === true, onChange: invalidate
        }
    });

    function invalidate() {
        generation++;
        config = undefined;
    }

    function rules() {
        return config ??= {
            keywords: parseSmartPingKeywords(settings.smartPingFiltersBlockedKeywords) ?? new Set(),
            users: parseReplyMentionIds(settings.smartPingFiltersBlockedUsers) ?? new Set(),
            general: settings.smartPingFiltersBlockEveryone === true
        };
    }

    function foreground(accountId: string) {
        if (!active || settings.smartPingFiltersEnabled !== true || (expectedAccount !== undefined && expectedAccount !== accountId)) return false;
        try { return currentPlace()?.currentUserId === accountId; } catch { return false; }
    }

    function matchesKeywords(content: unknown, selected: Rules) {
        if (!selected.keywords.size) return false;
        const text = readableKeywordText(content, maxSource).toLowerCase();
        return text !== "" && [...selected.keywords].some(keyword => text.includes(keyword));
    }

    // At delivery time, the message has not reached the cache yet. Only use
    // the already verified DM kind and the mentions targeting this account.
    const native: PrivateNotificationFilter = {
        enabled() {
            if (!active || settings.smartPingFiltersEnabled !== true) return false;
            const selected = rules();
            return selected.general || selected.keywords.size > 0 || selected.users.size > 0;
        },
        suppress({ accountId, kind }, message, author) {
            if (!foreground(accountId) || ((message.flags ?? 0) & hiddenOrSilent) !== 0) return false;
            const selected = rules();
            const general = kind === 3 && message.mention_everyone === true;
            const direct = Array.isArray(message.mentions) && message.mentions.length <= 100
                && message.mentions.some(mention => mention?.id === accountId);
            return (general || direct) && (selected.users.has(author) || (general && selected.general)
                || matchesKeywords(message.content, selected));
        }
    };

    async function check(scope: MessageLogPlace, args: string[], id: string, authorId: string, selected: Rules, version: number) {
        const byAuthor = selected.users.has(authorId);
        const proof = scope.guildId ? [scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId)] : ["", ""];
        try {
            const rows = await sql<Candidate & CachedChannelPermissions>(scope.guildId === null ? privateQuery : guildQuery,
                ...args, ...proof, logCacheKey(scope.channelId, id), id, authorId, selected.keywords.size && !byAuthor ? "keywords" : "");
            if (version !== generation || !foreground(scope.accountId) || rows.length !== 1) return false;
            const [row] = rows;
            if (scope.guildId !== null) {
                const allowed = effectiveCachedPermissions({ ...scope, guildId: scope.guildId }, row);
                if (allowed === undefined || (allowed & viewChannel) !== viewChannel) return false;
            }
            if (byAuthor || (selected.general && row.general === 1)) return true;
            return matchesKeywords(row.content, selected);
        } catch { return false; }
    }

    const suppressAlert: SuppressMentionAlert = (scope, id, authorId) => {
        if (!isSnowflake(id) || !isSnowflake(authorId) || authorId === scope.accountId || !foreground(scope.accountId)) return false;
        const selected = rules();
        if (!selected.general && !selected.keywords.size && !selected.users.has(authorId)) return false;
        const args = logScopeArgs(scope, true);
        if (!args) return false;
        const version = generation;
        const key = `${version}:${scope.accountId}:${scope.guildId ?? ""}:${scope.channelId}:${id}:${authorId}`;
        const existing = pending.get(key);
        if (existing) return existing;
        if (pending.size >= maxChecks) return false;
        const job = check({ ...scope }, args, id, authorId, selected, version).finally(() => pending.delete(key));
        pending.set(key, job);
        return job;
    };

    host.onAccountSwitch(accountId => { expectedAccount = accountId; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); });
    return { native, suppressAlert, module: { title: "SmartPingFilters", description: "Filtre les alertes de mentions selon tes mots, les auteurs et les mentions générales. Inclut les alertes natives des MP sur Sunbird compatible." } };
}
