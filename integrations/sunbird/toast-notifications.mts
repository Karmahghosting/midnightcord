/*
 * Midnightcord port of ToastNotifications by Skully, Ethan and Buzzy.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { readCachedFriends } from "./friendship-date.mts";
import {
    logCacheDocument, logCacheKey, logScopeArgs, messageLogCacheRetryMs, nonVisibleLogMessageFlags,
    verifiedLogChannel, verifiedPrivateLogChannel, type MessageLogPlace, type MessageLogStores
} from "./message-log-cache-scope.mts";
import { isSnowflake, parseReplyMentionIds } from "./portable-settings.mjs";
import type { AllowMessageAlert } from "./quiet-hours-alerts.mts";
import { inspectSecretText } from "./secret-guard-detector.mts";
import type { SuppressMentionAlert } from "./smart-ping-filters.mts";

type Preferences = {
    timeout?: number;
    maxNotifications?: number;
    directMessages?: boolean;
    groupMessages?: boolean;
    friendServerNotifications?: boolean;
    ignoreUsers?: string;
    notifyFor?: string;
};
type Settings = {
    toastNotificationsEnabled: boolean;
    toastNotificationsTimeout: number;
    toastNotificationsMax: number;
    toastNotificationsDirect: boolean;
    toastNotificationsGroups: boolean;
    toastNotificationsFriends: boolean;
    toastNotificationsIgnoreUsers: string;
    toastNotificationsChannels: string;
    toastNotificationsPreview: boolean;
};
type Setting<T> = {
    type: T extends string ? "text" : T extends number ? "number" : "switch";
    title: string;
    default: T;
    description?: string;
    onChange(): void;
};
type Incoming = { id?: unknown; channel_id?: unknown; guild_id?: unknown; type?: unknown; author?: { id?: unknown; }; };
type Cached = { type: unknown; author: unknown; body: unknown; };

interface Host {
    settings: { define(schema: { [K in keyof Settings]: Setting<Settings[K]> } & {
        toastNotificationsExample: { type: "button"; title: string; onPress(): void; };
    }): Readonly<Settings>; };
    gateway?: { messageCreate?: unknown; };
    on?(signal: unknown, handler: (message: Incoming) => void): void;
    stores?: MessageLogStores;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { channelId?: string | null; currentUserId?: string | null; };
        notify?(options: { title: string; body: string; durationMs: number; }): () => void;
    };
}

const title = "Notifications de messages en bannière";
const maxRecent = 256;
const maxPending = 8;
const maxSource = 8_000;
const hiddenOrSilent = nonVisibleLogMessageFlags | (1 << 12);
const contextLabel = new Map([
    [0, "Nouveau message dans un serveur"],
    [1, "Nouveau message privé"],
    [3, "Nouveau message dans un groupe privé"]
]);
const authorName = "COALESCE(JSON_EXTRACT(message.doc, '$.author.global_name'), JSON_EXTRACT(message.doc, '$.author.username'))";

// Select message text only when the current device enables previews.
const readExactMessage = `,
message AS (SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?5)
SELECT JSON_EXTRACT(channel.doc, '$.type') AS type,
    CASE WHEN ?8 = 'preview' AND LENGTH(${authorName}) <= 200 THEN ${authorName} END AS author,
    CASE WHEN ?8 = 'preview' AND JSON_TYPE(message.doc, '$.content') = 'text'
        AND LENGTH(JSON_EXTRACT(message.doc, '$.content')) <= ${maxSource} THEN JSON_EXTRACT(message.doc, '$.content') END AS body
FROM scope CROSS JOIN channel CROSS JOIN message
WHERE JSON_EXTRACT(message.doc, '$.id') = ?6 AND JSON_EXTRACT(message.doc, '$.author.id') = ?7
    AND JSON_EXTRACT(message.doc, '$.channel_id') = ?3 AND COALESCE(JSON_EXTRACT(message.doc, '$.guild_id'), ?4) = ?4
    AND JSON_TYPE(message.doc, '$.type') = 'integer' AND JSON_EXTRACT(message.doc, '$.type') IN (0, 19)
    AND COALESCE(JSON_TYPE(message.doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(message.doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(message.doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.is_message_request'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(channel.doc, '$.is_spam'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(channel.doc, '$.muted'), 'false') = 'false'
    AND (JSON_TYPE(message.doc, '$.flags') IS NULL OR (JSON_TYPE(message.doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(message.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(message.doc, '$.flags') & ${hiddenOrSilent}) = 0))
LIMIT 1`;

function boundedInteger(value: number | undefined, min: number, max: number, fallback: number) {
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function safePreview(value: unknown, limit: number) {
    if (typeof value !== "string" || value.length > maxSource) return "";
    const clean = value.normalize("NFKC").replace(/\p{Cf}/gu, "");
    const findings = inspectSecretText(clean);
    if (findings === "tooLong" || findings.length || /\b(?:(?:mc1|mct1|mct-link|mcl[12])\.|mcc1-)[\w-]{22,}/iu.test(clean)) return "[valeur masquée]";
    const preview = clean.replace(/\|\|[\s\S]*?(?:\|\||$)/gu, "[spoiler masqué]")
        .replace(/https?:\/\/\S+/giu, "[lien]").replace(/\p{Cc}|\p{Bidi_Control}/gu, " ").trim();
    const chars = Array.from(preview);
    return chars.length <= limit ? preview : chars.slice(0, limit).join("").trimEnd() + "…";
}

function defaultIds(value: string | undefined) {
    return value !== undefined && parseReplyMentionIds(value) ? value : "";
}

export function registerToastNotifications(host: Host, defaults: Preferences = {}, allowAlert?: AllowMessageAlert, suppressMention?: SuppressMentionAlert) {
    const { messageCreate } = host.gateway ?? {};
    const { ui, stores } = host;
    if (messageCreate == null || typeof host.on !== "function" || typeof stores?.sql !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.notify !== "function" || typeof host.sleep !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const notify = ui.notify.bind(ui);
    const sleep = host.sleep.bind(host);
    const sql = stores.sql.bind(stores);
    const notices = new Map<object, () => void>();
    const pending = new Map<string, object>();
    const recent = new Set<string>();
    let active = true;
    let generation = 0;
    let selectedAccount: string | null | undefined;

    function setting<T extends boolean | string | number>(type: Setting<T>["type"], title: string, value: T): Setting<T> {
        return { type, title, default: value, onChange: invalidate };
    }
    const settings = host.settings.define({
        toastNotificationsEnabled: {
            ...setting("switch", title, false),
            description: "Les bannières s’affichent indépendamment du mode Streamer et du statut Ne pas déranger. Les filtres PrivacyShield et Heures calmes s’appliquent."
        },
        toastNotificationsTimeout: setting("number", "Durée des bannières (1 à 15 secondes)", boundedInteger(defaults.timeout, 1, 15, 5)),
        toastNotificationsMax: setting("number", "Nombre maximal de bannières (1 à 5)", boundedInteger(defaults.maxNotifications, 1, 5, 3)),
        toastNotificationsDirect: setting("switch", "Afficher les messages privés individuels", defaults.directMessages !== false),
        toastNotificationsGroups: setting("switch", "Afficher les messages de groupe privé", defaults.groupMessages !== false),
        toastNotificationsFriends: setting("switch", "Afficher les messages de mes amis dans les serveurs", defaults.friendServerNotifications !== false),
        toastNotificationsIgnoreUsers: setting("text", "Ignorer ces utilisateurs (identifiants Discord)", defaultIds(defaults.ignoreUsers)),
        toastNotificationsChannels: setting("text", "Afficher aussi ces salons de serveur (identifiants Discord)", defaultIds(defaults.notifyFor)),
        toastNotificationsPreview: setting("switch", "Afficher un aperçu du message sur cet appareil", false),
        toastNotificationsExample: {
            type: "button", title: "Afficher un exemple de bannière",
            onPress() { if (foreground()) display(title, "Ceci est un exemple de notification Midnightcord."); }
        }
    });

    function dismiss(key: object) {
        const close = notices.get(key);
        notices.delete(key);
        try { close?.(); } catch { }
    }

    function invalidate() {
        generation++;
        pending.clear();
        for (const key of notices.keys()) dismiss(key);
    }

    function foreground(channel?: string) {
        if (!active) return;
        try {
            const place = where();
            if (isSnowflake(place?.currentUserId) && (selectedAccount === undefined || selectedAccount === place.currentUserId)
                && (channel === undefined || place.channelId !== channel)) return place.currentUserId;
        } catch { }
    }

    function display(title: string, body: string) {
        const durationMs = boundedInteger(settings.toastNotificationsTimeout, 1, 15, 5) * 1_000;
        const max = boundedInteger(settings.toastNotificationsMax, 1, 5, 3);
        while (notices.size >= max) dismiss(notices.keys().next().value!);
        try {
            const key = {};
            notices.set(key, notify({ title, body, durationMs }));
            void sleep(durationMs).then(() => notices.delete(key), () => dismiss(key));
        } catch { }
    }

    async function readCached(scope: MessageLogPlace, id: string, author: string, includePreview: boolean) {
        const args = logScopeArgs(scope, true);
        if (!args) return;
        const query = (scope.guildId === null ? verifiedPrivateLogChannel : verifiedLogChannel) + readExactMessage;
        const rows = await sql<Cached>(query, ...args,
            logCacheKey(scope.channelId, id), id, author, includePreview ? "preview" : "");
        if (rows.length === 1) return rows[0];
    }

    async function receive(event: Incoming) {
        const { id, channel_id: channel, guild_id: guild, type, author } = event ?? {};
        const authorId = author?.id;
        if (settings.toastNotificationsEnabled !== true || (type !== 0 && type !== 19)
            || !isSnowflake(id) || !isSnowflake(channel) || !isSnowflake(authorId) || (guild != null && !isSnowflake(guild))) return;

        const owner = foreground(channel);
        const ignored = parseReplyMentionIds(settings.toastNotificationsIgnoreUsers);
        const channels = parseReplyMentionIds(settings.toastNotificationsChannels);
        if (!owner || owner === authorId || !ignored || ignored.has(authorId) || !channels) return;
        const guildMatch = guild != null && channels.has(channel);
        const friends = guild != null && settings.toastNotificationsFriends === true;
        if (guild == null ? !settings.toastNotificationsDirect && !settings.toastNotificationsGroups : !guildMatch && !friends) return;

        const key = owner + ":" + id;
        if (recent.has(key) || pending.has(key) || pending.size >= maxPending) return;
        const ticket = {};
        const version = generation;
        pending.set(key, ticket);
        const current = () => version === generation && pending.get(key) === ticket
            && settings.toastNotificationsEnabled === true && foreground(channel) === owner;
        const include = settings.toastNotificationsPreview === true;
        const scope = { accountId: owner, guildId: guild ?? null, channelId: channel };
        try {
            if (friends && !guildMatch) {
                const approved = await readCachedFriends({ sql }, owner, [authorId]);
                if (!current() || !approved.has(authorId)) return;
            }
            let message = await readCached(scope, id, authorId, include);
            if (!message && current()) {
                await sleep(messageLogCacheRetryMs);
                if (current()) message = await readCached(scope, id, authorId, include);
            }
            if (!current() || !message) return;

            const { type, author, body } = message;
            const source = typeof type === "number" && contextLabel.get(type);
            if (!source || (type === 1 && !settings.toastNotificationsDirect) || (type === 3 && !settings.toastNotificationsGroups)) return;
            if (suppressMention && (await suppressMention(scope, id, authorId) || !current())) return;
            if (allowAlert?.(owner, authorId, id) === false) return;
            recent.add(key);
            if (recent.size > maxRecent) recent.delete(recent.values().next().value!);
            const preview = include && settings.toastNotificationsPreview === true ? safePreview(body, 180) : "";
            const label = preview && safePreview(author, 60);
            display(label ? source + " · " + label : source, preview || "Discord");
        } catch { }
        finally { if (pending.get(key) === ticket) pending.delete(key); }
    }

    host.onAccountSwitch(id => { selectedAccount = isSnowflake(id) ? id : null; invalidate(); recent.clear(); });
    host.onUnload(() => { active = false; invalidate(); recent.clear(); });
    try { host.on(messageCreate, message => { void receive(message); }); } catch { return; }
    return { title: "ToastNotifications", description: "Affiche des bannières réglables pour les DM et les salons sélectionnés." };
}
