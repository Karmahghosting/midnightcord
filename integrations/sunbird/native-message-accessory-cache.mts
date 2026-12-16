/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, messageLogCacheRetryMs, nonVisibleLogMessageFlags, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Projection = "header" | "reply" | "body" | "linkEmbeds" | "media" | "translation";
type Scope = { accountId: string; channelId: string; guildId: string | null; };
type Place = { currentUserId?: unknown; channelId?: unknown; guildId?: unknown; };
type Context = { messageId: string; channelId?: string | null; currentUserId?: string | null; guildId?: string | null; message?: unknown; };
type Accessory = { (): void; update?(messageId?: string): void; };
type AccessorySpec = { render(context: Context): unknown; shouldHydrate?(context: Context): boolean; };
type Event = { id?: unknown; ids?: unknown; channel_id?: unknown; edited_timestamp?: unknown; deleted?: unknown; redacted?: unknown; };
interface CacheHost {
    ui: { currentPlace?(): Place; };
    stores?: MessageLogStores;
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (event: Event) => void): void;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}
interface View {
    scope: Scope;
    entries: Map<string, Entry>;
    queues: Map<Projection, Entry[]>;
}
interface Entry {
    id: string;
    key: string;
    promise?: Promise<string | undefined>;
    resolve?(payload?: string): void;
    payload?: string;
    expires: number;
}

const maxEntries = 128;
const maxDrawnChannels = 128;
const maxChanges = 1_024;
const batchSize = 20;
const refreshAfter = 2_000;
const maxPayload = 96_000;
const hiddenChannel = 1 << 17;

function boundedText(document: string, field: string, limit: number) {
    const path = "'$." + field + "'";
    const value = "JSON_EXTRACT(" + document + ", " + path + ")";
    return "CASE WHEN JSON_TYPE(" + document + ", " + path + ") = 'text' AND LENGTH(CAST(" +
        value + " AS BLOB)) <= " + limit + " THEN " + value + " END";
}

function media(document: string) {
    return "JSON_OBJECT('url', " + boundedText(document, "url", 2048) +
        ", 'content_type', " + boundedText(document, "content_type", 100) +
        ", 'description', " + boundedText(document, "description", 2048) + ")";
}

const mediaAttachments = "SELECT JSON_GROUP_ARRAY(JSON_OBJECT('filename', " + boundedText("item", "filename", 300) +
    ", 'is_spoiler', JSON(CASE WHEN JSON_TYPE(item, '$.is_spoiler') = 'true' THEN 'true' ELSE 'false' END)" +
    ", 'url', " + boundedText("item", "url", 2048) + ", 'content_type', " + boundedText("item", "content_type", 100) +
    ", 'description', " + boundedText("item", "description", 2048) + ")) " +
    "FROM (SELECT value AS item FROM JSON_EACH(source.doc, '$.attachments') WHERE type = 'object' LIMIT 10)";
function mediaField(name: string) {
    const path = "'$." + name + "'";
    return "CASE WHEN JSON_TYPE(item, " + path + ") = 'object' THEN " + media("JSON_EXTRACT(item, " + path + ")") + " END";
}

const mediaEmbeds = "SELECT JSON_GROUP_ARRAY(JSON_OBJECT('type', " + boundedText("item", "type", 32) + ", 'url', " +
    boundedText("item", "url", 2048) + ", 'image', " + mediaField("image") +
    ", 'thumbnail', " + mediaField("thumbnail") + ", 'video', " + mediaField("video") + ")) " +
    "FROM (SELECT value AS item FROM JSON_EACH(source.doc, '$.embeds') WHERE type = 'object' LIMIT 10)";

const embedLink = boundedText("item", "url", 1024);
const embedLinks = "SELECT JSON_GROUP_ARRAY(" + embedLink + ") " +
    "FROM (SELECT value AS item FROM JSON_EACH(source.doc, '$.embeds') WHERE type = 'object' LIMIT 10) " +
    "WHERE TRIM(" + boundedText("item", "title", 1024) + ", CHAR(9, 10, 11, 12, 13, 32, 160)) <> '' AND " + embedLink + " IS NOT NULL";

const headerFields = [
    "'timestamp', " + boundedText("source.doc", "timestamp", 64),
    "'edited_timestamp', " + boundedText("source.doc", "edited_timestamp", 64),
    "'nonce', CASE WHEN JSON_TYPE(source.doc, '$.nonce') IN ('text', 'integer') AND LENGTH(CAST(JSON_EXTRACT(source.doc, '$.nonce') AS TEXT)) <= 20 THEN CAST(JSON_EXTRACT(source.doc, '$.nonce') AS TEXT) END",
    "'pinned', JSON(CASE WHEN JSON_TYPE(source.doc, '$.pinned') = 'true' THEN 'true' ELSE 'false' END)",
    "'author', JSON_OBJECT('id', " + boundedText("source.doc", "author.id", 20) +
        ", 'bot', JSON(CASE WHEN JSON_TYPE(source.doc, '$.author.bot') = 'true' THEN 'true' ELSE 'false' END)" +
        ", 'system', JSON(CASE WHEN JSON_TYPE(source.doc, '$.author.system') = 'true' THEN 'true' ELSE 'false' END)" +
        ", 'public_flags', CASE WHEN JSON_TYPE(source.doc, '$.author.public_flags') = 'integer' THEN JSON_EXTRACT(source.doc, '$.author.public_flags') END)",
    "'webhook_id', " + boundedText("source.doc", "webhook_id", 20),
    "'application_id', CASE WHEN COALESCE(JSON_TYPE(source.doc, '$.application_id'), 'null') <> 'null' THEN JSON('true') END",
    "'interaction_metadata', CASE WHEN JSON_TYPE(source.doc, '$.interaction_metadata') = 'object' THEN JSON('{}') END",
    "'member', JSON_OBJECT('communication_disabled_until', " + boundedText("source.doc", "member.communication_disabled_until", 64) + ")",
    "'message_reference', CASE WHEN JSON_TYPE(source.doc, '$.message_reference') = 'object' THEN JSON_OBJECT(" +
        "'type', CASE WHEN JSON_TYPE(source.doc, '$.message_reference.type') = 'integer' THEN JSON_EXTRACT(source.doc, '$.message_reference.type') END" +
        ", 'message_id', " + boundedText("source.doc", "message_reference.message_id", 20) +
        ", 'channel_id', " + boundedText("source.doc", "message_reference.channel_id", 20) + ") END",
];

const referenceId = boundedText("source.doc", "message_reference.message_id", 20);
const parentKey = "SUBSTR('00000000000000000000' || ?3, -20) || ':' || SUBSTR('00000000000000000000' || " + referenceId + ", -20)";
const inlineParent = "CASE WHEN JSON_TYPE(source.doc, '$.referenced_message') = 'object'" +
    " AND JSON_EXTRACT(source.doc, '$.referenced_message.id') = JSON_EXTRACT(source.doc, '$.message_reference.message_id')" +
    " AND JSON_EXTRACT(source.doc, '$.referenced_message.channel_id') = ?3" +
    " AND COALESCE(JSON_EXTRACT(source.doc, '$.referenced_message.guild_id'), ?4) = ?4" +
    " AND COALESCE(JSON_TYPE(source.doc, '$.referenced_message.deleted'), 'null') IN ('null','false')" +
    " AND COALESCE(JSON_TYPE(source.doc, '$.referenced_message.deleted_at'), 'null') = 'null'" +
    " AND COALESCE(JSON_TYPE(source.doc, '$.referenced_message.redacted'), 'null') IN ('null','false')" +
    " AND (JSON_TYPE(source.doc, '$.referenced_message.flags') IS NULL OR (JSON_TYPE(source.doc, '$.referenced_message.flags') = 'integer'" +
    " AND (JSON_EXTRACT(source.doc, '$.referenced_message.flags') & " + nonVisibleLogMessageFlags + ") = 0))" +
    " THEN JSON_OBJECT('id', " + boundedText("source.doc", "referenced_message.id", 20) +
    ", 'channel_id', ?3, 'timestamp', " + boundedText("source.doc", "referenced_message.timestamp", 64) + ") END";
const cachedParent = "(SELECT JSON_OBJECT('id', " + referenceId + ", 'channel_id', ?3, 'timestamp', " +
    boundedText("original.doc", "timestamp", 64) + ") FROM (SELECT " + logCacheDocument + " AS doc FROM messages WHERE k = " + parentKey + ") AS original" +
    " WHERE JSON_EXTRACT(original.doc, '$.id') = " + referenceId + " AND JSON_EXTRACT(original.doc, '$.channel_id') = ?3" +
    " AND COALESCE(JSON_EXTRACT(original.doc, '$.guild_id'), ?4) = ?4" +
    " AND COALESCE(JSON_TYPE(original.doc, '$.deleted'), 'null') IN ('null','false')" +
    " AND COALESCE(JSON_TYPE(original.doc, '$.deleted_at'), 'null') = 'null'" +
    " AND COALESCE(JSON_TYPE(original.doc, '$.redacted'), 'null') IN ('null','false')" +
    " AND (JSON_TYPE(original.doc, '$.flags') IS NULL OR (JSON_TYPE(original.doc, '$.flags') = 'integer'" +
    " AND JSON_EXTRACT(original.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(original.doc, '$.flags') & " + nonVisibleLogMessageFlags + ") = 0)))";
const parent = "CASE WHEN COALESCE(JSON_EXTRACT(source.doc, '$.type'), -1) <> 19" +
    " OR JSON_TYPE(source.doc, '$.referenced_message') IS 'null' OR " +
    "COALESCE(JSON_EXTRACT(source.doc, '$.message_reference.channel_id') = ?3, 0) = 0 THEN NULL" +
    " WHEN EXISTS (SELECT 1 FROM messages WHERE k = " + parentKey + ") THEN " + cachedParent +
    " ELSE " + inlineParent + " END";

const bodyFields = ["'content', " + boundedText("source.doc", "content", 32_000)];
const fields = {
    header: headerFields,
    reply: [...headerFields, "'referenced_message', JSON(" + parent + ")"],
    body: bodyFields,
    linkEmbeds: [...bodyFields, "'embed_links', CASE WHEN JSON_TYPE(source.doc, '$.embeds') = 'array'" +
        " AND (COALESCE(JSON_EXTRACT(source.doc, '$.flags'), 0) & 4) = 0 THEN JSON((" + embedLinks + ")) END"],
    translation: [
        "'content', " + boundedText("source.doc", "content", 16_000),
        "'author', JSON_OBJECT('id', " + boundedText("source.doc", "author.id", 20) +
            ", 'bot', JSON(CASE WHEN JSON_TYPE(source.doc, '$.author.bot') = 'true' THEN 'true' ELSE 'false' END))"
    ],
    media: [
        "'content', " + boundedText("source.doc", "content", 8_000),
        "'attachments', CASE WHEN JSON_TYPE(source.doc, '$.attachments') = 'array' THEN JSON((" + mediaAttachments + ")) END",
        "'embeds', CASE WHEN JSON_TYPE(source.doc, '$.embeds') = 'array' THEN JSON((" + mediaEmbeds + ")) END"
    ]
};

function query(projection: Projection, count: number) {
    const pairs = Array.from({ length: count }, (_, index) => "(?" + (index * 2 + 5) + ", ?" + (index * 2 + 6) + ")").join(", ");
    return [
        "WITH owner AS (SELECT " + logCacheDocument + " AS doc FROM meta WHERE k = 'me'),",
        "channel AS (SELECT " + logCacheDocument + " AS doc FROM channels WHERE k = ?2),",
        "scope AS (SELECT 1 FROM owner CROSS JOIN channel WHERE JSON_EXTRACT(owner.doc, '$.id') = ?1",
        "    AND JSON_EXTRACT(channel.doc, '$.id') = ?3 AND JSON_TYPE(channel.doc, '$.type') = 'integer'",
        "    AND ((?4 = '' AND JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL AND JSON_EXTRACT(channel.doc, '$.type') IN (1, 3))",
        "      OR (?4 <> '' AND COALESCE(JSON_EXTRACT(channel.doc, '$.guild_id'), ?4) = ?4",
        "        AND JSON_EXTRACT(channel.doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13, 15, 16)))",
        "    AND COALESCE(JSON_TYPE(channel.doc, '$.nsfw'), 'false') = 'false'",
        "    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')",
        "    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'",
        "    AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'null') IN ('null', 'false')",
        "    AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'",
        "      AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & " + hiddenChannel + ") = 0))),",
        "wanted(id, entry) AS (VALUES " + pairs + "),",
        "source AS (SELECT wanted.id, " + logCacheDocument + " AS doc FROM wanted JOIN messages ON messages.k = wanted.entry)",
        "SELECT source.id, JSON_OBJECT('id', source.id, 'channel_id', ?3, 'guild_id', NULLIF(?4, ''),",
        "    'type', CASE WHEN JSON_TYPE(source.doc, '$.type') = 'integer' THEN JSON_EXTRACT(source.doc, '$.type') END,",
        "    'flags', JSON_EXTRACT(source.doc, '$.flags'), " + fields[projection].join(",\n    ") + ") AS payload,",
        "    " + boundedText("source.doc", "edited_timestamp", 64) + " AS edited",
        "FROM scope CROSS JOIN source WHERE JSON_EXTRACT(source.doc, '$.id') = source.id AND JSON_EXTRACT(source.doc, '$.channel_id') = ?3",
        "    AND COALESCE(JSON_EXTRACT(source.doc, '$.guild_id'), ?4) = ?4",
        "    AND COALESCE(JSON_TYPE(source.doc, '$.deleted'), 'null') IN ('null', 'false')",
        "    AND COALESCE(JSON_TYPE(source.doc, '$.deleted_at'), 'null') = 'null'",
        "    AND COALESCE(JSON_TYPE(source.doc, '$.redacted'), 'null') IN ('null', 'false')",
        "    AND (JSON_TYPE(source.doc, '$.flags') IS NULL OR (JSON_TYPE(source.doc, '$.flags') = 'integer'",
        "       AND JSON_EXTRACT(source.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(source.doc, '$.flags') & " + nonVisibleLogMessageFlags + ") = 0))",
        "LIMIT " + count
    ].join("\n");
}

function remember<T>(entries: Map<string, T>, key: string, value: T, limit: number) {
    entries.delete(key);
    const oldest = entries.keys().next().value;
    if (entries.size >= limit && oldest !== undefined) entries.delete(oldest);
    entries.set(key, value);
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.accountId === right?.accountId && left.channelId === right.channelId && left.guildId === right.guildId;
}

export function createNativeMessageAccessoryCache(host: CacheHost) {
    if (typeof host.ui.currentPlace !== "function" || typeof host.stores?.sql !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const here = host.ui.currentPlace.bind(host.ui);
    const sql = host.stores.sql.bind(host.stores);
    const updates = new Set<Accessory>();
    const drawnChannels = new Map<string, true>();
    const deletions = new Map<string, true>();
    const edits = new Map<string, string>();
    let editRetry = false;
    let active = true;
    let knownAccount: string | null | undefined;
    let view: View | undefined;
    let draining = false;

    function foreground(): Scope | undefined {
        if (!active) return;
        try {
            const { currentUserId, channelId, guildId } = here();
            if (isSnowflake(currentUserId) && isSnowflake(channelId)
                && (guildId == null || isSnowflake(guildId)) && (knownAccount === undefined || knownAccount === currentUserId)) {
                return { accountId: currentUserId, channelId, guildId: guildId ?? null };
            }
        } catch { }
    }

    function clear() {
        const previous = view;
        view = undefined;
        for (const entry of previous?.entries.values() ?? []) entry.resolve?.();
    }

    function redraw() {
        for (const accessory of updates) {
            if (typeof accessory.update !== "function") continue;
            try { accessory.update(); } catch { }
            break;
        }
    }

    function wasDeleted(accountId: string, id: string) {
        return deletions.has(accountId + ":" + id);
    }

    async function read(scope: Scope, projection: Projection, batch: Entry[]) {
        const results = new Map<string, string>();
        try {
            const guild = scope.guildId ?? "";
            const rows = await sql<{ id: unknown; payload: unknown; edited: unknown; }>(query(projection, batch.length), scope.accountId,
                logCacheKey(guild, scope.channelId), scope.channelId, guild,
                ...batch.flatMap(({ id }) => [id, logCacheKey(scope.channelId, id)]));
            if (!Array.isArray(rows) || rows.length > batch.length) return results;
            for (const row of rows) {
                if (!row || typeof row.id !== "string" || !batch.some(entry => entry.id === row.id) || results.has(row.id)
                    || typeof row.payload !== "string" || row.payload.length > maxPayload) return new Map<string, string>();
                const edited = edits.get(scope.accountId + ":" + row.id);
                if (!wasDeleted(scope.accountId, row.id) && (edited === undefined || row.edited === edited)) results.set(row.id, row.payload);
            }
        } catch { }
        return results;
    }

    async function drain() {
        try {
            while (view?.queues.size) {
                const current = view;
                if (!sameScope(current.scope, foreground())) { clear(); return; }
                const next = current.queues.entries().next().value;
                if (!next) return;
                const [projection, queue] = next;
                const batch = queue.splice(0, batchSize);
                if (!queue.length) current.queues.delete(projection);
                const found = await read(current.scope, projection, batch);
                if (view !== current) continue;
                if (!sameScope(current.scope, foreground())) { clear(); return; }
                const expires = Date.now() + refreshAfter;
                for (const entry of batch) {
                    if (current.entries.get(entry.key) !== entry) continue;
                    entry.payload = found.get(entry.id);
                    entry.expires = !entry.payload && edits.has(current.scope.accountId + ":" + entry.id) ? 0 : expires;
                    entry.resolve?.(entry.payload);
                    entry.resolve = undefined;
                    entry.promise = undefined;
                }
            }
        } finally { draining = false; }
    }

    function lookup(current: View, projection: Projection, id: string) {
        const key = projection + ":" + id;
        const entry = current.entries.get(key);
        if (entry?.promise) return entry.promise;
        if (entry && entry.expires > Date.now()) return entry.payload;
        current.entries.delete(key);
        if (current.entries.size >= maxEntries) {
            const oldest = [...current.entries.values()].find(item => !item.promise);
            if (!oldest) return;
            current.entries.delete(oldest.key);
        }
        const next: Entry = { id, key, expires: 0 };
        next.promise = new Promise(resolve => { next.resolve = resolve; });
        current.entries.set(key, next);
        const queue = current.queues.get(projection) ?? [];
        queue.push(next);
        current.queues.set(projection, queue);
        if (!draining) {
            draining = true;
            void Promise.resolve().then(drain);
        }
        return next.promise;
    }

    function render(spec: AccessorySpec, enabled: () => boolean, projection: Projection, context: Context): unknown {
        if (context?.message != null) return spec.render(context);
        if (!enabled() || !isSnowflake(context?.messageId)) return;
        const scope = foreground();
        if (!scope || (context.channelId != null && context.channelId !== scope.channelId)
            || (context.currentUserId != null && context.currentUserId !== scope.accountId)
            || (context.guildId != null && context.guildId !== scope.guildId) || wasDeleted(scope.accountId, context.messageId)) return;
        const authorized = scope;
        const scopedContext = {
            ...context, channelId: authorized.channelId, currentUserId: authorized.accountId, guildId: authorized.guildId
        };
        const needsMessage = () => !spec.shouldHydrate || spec.shouldHydrate(scopedContext);
        if (!needsMessage()) return;
        if (!view || !sameScope(scope, view.scope)) {
            clear();
            view = { scope, entries: new Map(), queues: new Map() };
        }
        const current = view;
        const result = lookup(current, projection, context.messageId);

        function display(payload: string | undefined) {
            if (!payload || view !== current || !enabled() || !needsMessage() || wasDeleted(authorized.accountId, context.messageId)) return;
            let message;
            try { message = JSON.parse(payload, (_, value) => value === null ? undefined : value); } catch { return; }
            if (message?.id !== context.messageId || message.channel_id !== authorized.channelId
                || (message.guild_id ?? null) !== authorized.guildId) return;
            if (projection === "reply" && isSnowflake(message.referenced_message?.id)
                && wasDeleted(authorized.accountId, message.referenced_message.id)) delete message.referenced_message;
            const channelKey = authorized.accountId + ":" + authorized.channelId;
            if (!drawnChannels.has(channelKey) && drawnChannels.size >= maxDrawnChannels) void Promise.resolve().then(redraw);
            remember(drawnChannels, channelKey, true, maxDrawnChannels);
            const result = spec.render({ ...scopedContext, message });
            return result instanceof Promise
                ? result.then(value => view === current && sameScope(authorized, foreground()) && enabled() && needsMessage() ? value : undefined)
                : result;
        }

        return result instanceof Promise
            ? result.then(payload => sameScope(scope, foreground()) ? display(payload) : undefined)
            : display(result);
    }

    function changed(event: Event, deletion = false) {
        if (!active || !isSnowflake(event?.channel_id)) return;
        const accountId = foreground()?.accountId ?? knownAccount;
        if (!isSnowflake(accountId)) return;
        const key = accountId + ":" + event.channel_id;
        const edit = typeof event.edited_timestamp === "string" && event.edited_timestamp.length <= 64 && event.edited_timestamp;
        if (deletion || event.deleted === true || event.redacted === true) {
            const ids = Array.isArray(event.ids) ? event.ids.slice(0, 100).filter(isSnowflake) : [event.id].filter(isSnowflake);
            for (const id of ids) remember(deletions, accountId + ":" + id, true, maxChanges);
        } else if (edit && isSnowflake(event.id)) {
            remember(edits, accountId + ":" + event.id, edit, maxChanges);
        }
        if (view?.scope.accountId === accountId && view.scope.channelId === event.channel_id) {
            clear();
        } else if (!drawnChannels.has(key)) {
            return;
        }
        redraw();
        if (!deletion && !editRetry && typeof host.sleep === "function") {
            editRetry = true;
            void host.sleep(messageLogCacheRetryMs).then(() => {
                editRetry = false;
                if (!active || foreground()?.accountId !== accountId) return;
                clear();
                redraw();
            }, () => { editRetry = false; });
        }
    }
    if (host.gateway?.messageUpdate != null) host.on?.(host.gateway.messageUpdate, event => changed(event));
    for (const signal of [host.gateway?.messageDelete, host.gateway?.messageDeleteBulk]) {
        if (signal != null) host.on?.(signal, event => changed(event, true));
    }
    host.onAccountSwitch(accountId => {
        knownAccount = isSnowflake(accountId) ? accountId : null;
        drawnChannels.clear();
        clear();
        redraw();
    });
    host.onUnload(() => {
        active = false;
        clear();
        updates.clear();
        drawnChannels.clear();
        deletions.clear();
        edits.clear();
    });

    return {
        render,
        wasDeleted,
        track(accessory: Accessory) {
            if (typeof accessory !== "function") return accessory;
            updates.add(accessory);
            const remove = () => { updates.delete(accessory); accessory(); };
            return typeof accessory.update === "function" ? Object.assign(remove, { update: accessory.update.bind(accessory) }) : remove;
        }
    };
}

export function withNativeMessageAccessory<
    Host extends { ui: { addMessageAccessory?: (spec: AccessorySpec) => Accessory; }; }
>(host: Host, cache: ReturnType<typeof createNativeMessageAccessoryCache>, enabled: () => boolean, projection: Projection,
    measure?: (render: AccessorySpec["render"]) => AccessorySpec["render"]) {
    const raw = host.ui;
    const add = raw.addMessageAccessory?.bind(raw);
    const ui = new Proxy(Object.create(null) as Host["ui"], {
        get(_, key) {
            if (key === "isNativeDesktopMessageAccessory") return true;
            if (key === "wasNativeMessageDeleted") return cache?.wasDeleted;
            if (key === "addMessageAccessory" && add && cache) {
                return (spec: AccessorySpec) => {
                    const { shouldHydrate, ...nativeSpec } = spec;
                    const measured = measure ? { ...spec, render: measure(spec.render) } : spec;
                    return cache.track(add({ ...nativeSpec, render: context => cache.render(measured, enabled, projection, context) }));
                };
            }
            return Reflect.get(raw, key);
        }
    });
    return { ...host, ui };
}
