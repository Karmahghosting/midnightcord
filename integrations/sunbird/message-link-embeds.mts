/* Midnightcord port of the MessageLinkEmbeds message preview. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import {
    logCacheDocument, logCacheKey, logScopeArgs, nonVisibleLogMessageFlags, sameLogScope, verifiedLogChannel,
    type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Place = { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
type MessageContext = Place & {
    messageId: string;
    message?: { id: string; channel_id: string; guild_id?: string | null; content?: string; flags?: number; };
};
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Remover = (() => void) & { update?(id?: string): void; };
type Preview = { text: string; };

interface Host {
    settings: { define(schema: { messageLinkEmbedsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly messageLinkEmbedsEnabled: boolean; }; };
    stores?: MessageLogStores;
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (change: Change) => void): void;
    onAccountSwitch?(handler: (account: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui?: {
        currentPlace?(): Place;
        addMessageAccessory?(spec: { placement: "content"; render(context: MessageContext): Promise<Preview | undefined>; }): Remover;
    };
}

const maxContent = 4_000;
const maxExcerpt = 280;
const maxLinks = 2;
const maxWatched = 128;
const blockedFlags = nonVisibleLogMessageFlags | (1 << 2) | (1 << 13);
const unsafeText = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Bidi_Control}\p{Surrogate}]/u;
const urlLike = /\b[a-z][a-z\d+.-]*:\S|\/\/\S|[\p{L}\p{M}\p{N}-][.\u3002\uff61][\p{L}\p{M}\p{N}-]{2}|\b(?:\d{1,3}\.){3}\d{1,3}\b/iu;
const messageLinks = /(?:^|[\s(\[])https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/([1-9]\d{16,19})\/([1-9]\d{16,19})\/([1-9]\d{16,19})(?=$|\s|[)\].,!?:;]+(?:$|\s))/gi;

function acceptedContent(value: unknown): value is string {
    return typeof value === "string" && value.length <= maxContent && !unsafeText.test(value);
}

function inspection(text: string) {
    return text.normalize("NFKC").replace(/\p{Cf}/gu, "");
}

function targets(source: string, scope: MessageLogScope, sourceId: string) {
    const ids = new Set<string>();
    const examined = inspection(source);
    if (examined.includes("||") || examined.includes("`")) return [];
    for (const [, guild, channel, id] of source.matchAll(messageLinks)) {
        if (guild !== scope.guildId || channel !== scope.channelId || id === sourceId || !isSnowflake(id)) continue;
        ids.add(id);
        if (ids.size >= maxLinks) break;
    }
    return [...ids];
}

function excerpt(value: string) {
    const text = value.replace(/\s+/gu, " ").trim();
    const examined = inspection(text);
    if (!text || examined.includes("||") || /^(?:SC:|🔒SECURE:|NC_WP:)/u.test(examined)
        || urlLike.test(examined) || inspectSecretText(examined).length) return;
    if (text.length <= maxExcerpt) return text;
    return text.slice(0, maxExcerpt - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…";
}

const previewSql = verifiedLogChannel + `, requested AS (
    SELECT JSON_EXTRACT(value, '$[0]') AS id, JSON_EXTRACT(value, '$[1]') AS entry FROM JSON_EACH(?5)
), scoped_messages AS (
    SELECT requested.id, ${logCacheDocument} AS doc
    FROM scope CROSS JOIN requested JOIN messages ON messages.k = requested.entry
)
SELECT id, JSON_EXTRACT(doc, '$.content') AS content FROM scoped_messages
WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = id AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
    AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?4)
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${blockedFlags}) = 0))
    AND JSON_TYPE(doc, '$.content') = 'text'
    AND LENGTH(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB)) <= ${maxContent * 4}
    AND INSTR(CAST(JSON_EXTRACT(doc, '$.content') AS BLOB), X'00') = 0`;

export function registerMessageLinkEmbeds(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores, gateway } = host;
    if (typeof ui?.currentPlace !== "function" || typeof ui.addMessageAccessory !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.on !== "function"
        || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;

    const currentPlace = ui.currentPlace.bind(ui);
    const sql = stores.sql.bind(stores);
    let active = true;
    let account: string | null | undefined;
    let view: MessageLogScope | undefined;
    let accessory: Remover | undefined;
    const watched = new Map<string, { links: string[]; }>();
    const settings = host.settings.define({
        messageLinkEmbedsEnabled: {
            type: "switch", title: "Aperçus des liens de messages", default: defaults.enabled === true, onChange: invalidate
        }
    });

    function foreground(): MessageLogScope | undefined {
        if (!active || settings.messageLinkEmbedsEnabled !== true) return;
        try {
            const { currentUserId: accountId, guildId, channelId } = currentPlace();
            if (isSnowflake(accountId) && isSnowflake(guildId) && isSnowflake(channelId)
                && (account === undefined || account === accountId)) return { accountId, guildId, channelId };
        } catch { }
    }

    function invalidate() {
        view = undefined;
        watched.clear();
        try { accessory?.update?.(); } catch { }
    }

    function changed(event: Change) {
        const scope = foreground();
        if (!scope || !sameLogScope(scope, view) || event?.channel_id !== scope.channelId
            || (event.guild_id != null && event.guild_id !== scope.guildId)) return;
        const ids = Array.isArray(event.ids) && event.ids.length <= 100 ? new Set(event.ids.filter(isSnowflake)) : new Set([event.id]);
        for (const [source, entry] of [...watched]) {
            if (!ids.has(source) && !entry.links.some(id => ids.has(id))) continue;
            watched.delete(source);
            try { accessory?.update?.(source); } catch { }
        }
    }

    accessory = ui.addMessageAccessory({
        placement: "content",
        async render(context) {
            const scope = foreground();
            if (!scope) return;
            if (!sameLogScope(scope, view)) { view = scope; watched.clear(); }
            const { messageId, message } = context;
            if (!isSnowflake(messageId)
                || (context.currentUserId != null && context.currentUserId !== scope.accountId)
                || (context.channelId != null && context.channelId !== scope.channelId)
                || (context.guildId != null && context.guildId !== scope.guildId)) return;
            watched.delete(messageId);
            if (!message || message.id !== messageId || message.channel_id !== scope.channelId
                || (message.guild_id != null && message.guild_id !== scope.guildId)
                || (message.flags !== undefined && (!Number.isInteger(message.flags) || message.flags < 0
                    || message.flags > 0xffffffff || (message.flags & blockedFlags)))
                || !acceptedContent(message.content) || watched.size >= maxWatched) return;

            const source = message.content;
            const links = targets(source, scope, messageId);
            if (!links.length) return;
            const args = logScopeArgs(scope);
            if (!args) return;
            const entry = { links };
            watched.set(messageId, entry);
            let rendered = false;
            try {
                const ids = [messageId, ...links];
                const requested = JSON.stringify(ids.map(id => [id, logCacheKey(scope.channelId, id)]));
                const rows = await sql<{ id: unknown; content: unknown; }>(previewSql, ...args, requested);
                if (watched.get(messageId) !== entry || !sameLogScope(scope, foreground()) || rows.length > ids.length) return;

                const cache = new Map<string, string>();
                for (const row of rows) {
                    if (!isSnowflake(row.id) || !ids.includes(row.id) || !acceptedContent(row.content) || cache.has(row.id)) return;
                    cache.set(row.id, row.content);
                }
                if (cache.get(messageId) !== source) return;
                const previews = links.flatMap(id => {
                    const target = cache.get(id);
                    const preview = target && excerpt(target);
                    return preview ? ["Message lié · " + preview] : [];
                });
                if (previews.length) {
                    rendered = true;
                    return { text: previews.join("\n") };
                }
            } catch { }
            finally { if (!rendered && watched.get(messageId) === entry) watched.delete(messageId); }
        }
    });

    if (typeof accessory.update !== "function") { accessory(); return; }
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        watched.clear();
        accessory?.();
    });
    return {
        title: "MessageLinkEmbeds",
        description: "Prévisualise les liens vers des messages déjà en cache dans le salon actuel."
    };
}
