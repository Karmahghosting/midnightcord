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
    respectDoNotDisturb?: boolean;
    disableInStreamerMode?: boolean;
    timeout?: number;
    maxNotifications?: number;
    directMessages?: boolean;
    groupMessages?: boolean;
    friendServerNotifications?: boolean;
    ignoreUsers?: string;
    notifyFor?: string;
};
type Settings = {
    toastNotificationsDnd: boolean;
    toastNotificationsStreamer: boolean;
    toastNotificationsEnabled: boolean;
    toastNotificationsTimeout: number;
    toastNotificationsMax: number;
    toastNotificationsDirect: boolean;
    toastNotificationsGroups: boolean;
    toastNotificationsFriends: boolean;
    toastNotificationsIgnoreUsers: string;
    toastNotificationsChannels: string;
    toastNotificationsPreview: boolean;
    toastNotificationsContextTitle: boolean;
    toastNotificationsReplyTitle: boolean;
};
type Setting<T> = {
    type: T extends string ? "text" : T extends number ? "number" : "switch";
    title: string;
    default: T;
    description?: string;
    onChange(): void;
};
type Bounds = { min: number; max: number; };
type NumberSetting = Setting<number> & Bounds & { writable: true; };
type Incoming = { id?: unknown; channel_id?: unknown; guild_id?: unknown; type?: unknown; author?: { id?: unknown; }; };
type Cached = { type: unknown; author: unknown; body: unknown; channelName?: unknown; guildName?: unknown; replyAuthor?: unknown; };
type Destination = { scope: MessageLogPlace; id: string; author: string; type: number; };
type Session = { session_id?: string; status?: string; };
type Presence = Session & { user?: { id?: string; }; sessions?: Session[]; };
type StreamState = {
    isStreaming(account: string): boolean;
    onStreamerChange(handler: () => void): () => void;
};
type CacheRead = { preview?: boolean; location?: boolean; navigation?: boolean; reply?: boolean; };

interface Host {
    settings: { define(schema: { [K in keyof Settings]: Settings[K] extends number ? NumberSetting : Setting<Settings[K]> } & {
        toastNotificationsExample: { type: "button"; title: string; onPress(): void; };
    }): Readonly<Settings>; };
    gateway?: { messageCreate?: unknown; ready?: unknown; presenceUpdate?: unknown; sessionsReplace?: unknown; };
    hook?<T>(signal: unknown, handler: { after(payload: T, ok: boolean): void; }): void;
    on?(signal: unknown, handler: (message: Incoming) => void): void;
    stores?: MessageLogStores;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { channelId?: string | null; currentUserId?: string | null; guildId?: string | null; };
        notify?(options: { title: string; body: string; durationMs: number; onPress?(): void; }): () => void;
        openUrl?(url: string): void;
    };
}

const title = "Notifications de messages en bannière";
const maxRecent = 256;
const maxPending = 8;
const maxSource = 8_000;
const timeoutBounds = { min: 1, max: 15 };
const maxNoticesBounds = { min: 1, max: 5 };
const hiddenOrSilent = nonVisibleLogMessageFlags | (1 << 12);
const contextLabel = new Map([
    [0, "Nouveau message dans un serveur"],
    [1, "Nouveau message privé"],
    [3, "Nouveau message dans un groupe privé"]
]);
const authorName = "COALESCE(JSON_EXTRACT(message.doc, '$.author.global_name'), JSON_EXTRACT(message.doc, '$.author.username'))";

const guildChannelLocation = `JSON_EXTRACT(channel.doc, '$.guild_id') = ?4 AND JSON_EXTRACT(channel.doc, '$.type') = 0
    AND COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'null') IN ('null', 'false')`;
const guildName = "COALESCE(JSON_EXTRACT(guild.doc, '$.properties.name'), JSON_EXTRACT(guild.doc, '$.name'))";

// Use only the server and membership keyed to this notice and the active account.
const exactLocation = `,
    CASE WHEN ${guildChannelLocation} AND JSON_TYPE(channel.doc, '$.name') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(channel.doc, '$.name') AS BLOB)) <= 512
        THEN JSON_EXTRACT(channel.doc, '$.name') END AS channelName,
    CASE WHEN ${guildChannelLocation} THEN (
        SELECT ${guildName}
        FROM (SELECT ${logCacheDocument} AS doc FROM guilds WHERE k = ?9) AS guild
        CROSS JOIN (SELECT ${logCacheDocument} AS doc FROM members WHERE k = ?10) AS member
        WHERE COALESCE(JSON_EXTRACT(guild.doc, '$.properties.id'), JSON_EXTRACT(guild.doc, '$.id')) = ?4
            AND COALESCE(JSON_EXTRACT(guild.doc, '$.properties.id'), ?4) = ?4
            AND COALESCE(JSON_EXTRACT(guild.doc, '$.id'), ?4) = ?4
            AND COALESCE(JSON_TYPE(guild.doc, '$.properties'), 'null') IN ('null', 'object')
            AND COALESCE(JSON_TYPE(guild.doc, '$.unavailable'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(guild.doc, '$.properties.unavailable'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(guild.doc, '$.deleted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(guild.doc, '$.deleted_at'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(guild.doc, '$.redacted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_EXTRACT(member.doc, '$.user_id'), JSON_EXTRACT(member.doc, '$.user.id')) = ?1
            AND COALESCE(JSON_EXTRACT(member.doc, '$.user_id'), ?1) = ?1
            AND (COALESCE(JSON_TYPE(member.doc, '$.user'), 'null') = 'null' OR JSON_EXTRACT(member.doc, '$.user.id') = ?1)
            AND COALESCE(JSON_EXTRACT(member.doc, '$.guild_id'), ?4) = ?4
            AND COALESCE(JSON_TYPE(member.doc, '$.pending'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(member.doc, '$.deleted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(member.doc, '$.deleted_at'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(member.doc, '$.redacted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(member.doc, '$.unavailable'), 'null') IN ('null', 'false')
            AND TYPEOF(${guildName}) = 'text' AND LENGTH(CAST(${guildName} AS BLOB)) <= 512
        LIMIT 1
    ) END AS guildName`;

// Select message text only when the current device enables previews.
const verifiedNavigationChannel = `AND (
    (?4 = '' AND COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null', 'false'))
    OR (${guildChannelLocation})
)`;
// Use only the reply snapshot already attached to this message. Never request
// another message, access a different channel or project the quoted content.
const replyName = "COALESCE(JSON_EXTRACT(message.doc, '$.referenced_message.author.global_name'), JSON_EXTRACT(message.doc, '$.referenced_message.author.username'))";
const replyTitle = `,
    CASE WHEN ?8 = 'preview' AND JSON_EXTRACT(message.doc, '$.type') = 19
        AND JSON_EXTRACT(message.doc, '$.referenced_message.channel_id') = ?3
        AND COALESCE(JSON_EXTRACT(message.doc, '$.message_reference.channel_id'), ?3) = ?3
        AND COALESCE(JSON_EXTRACT(message.doc, '$.message_reference.guild_id'), ?4) = ?4
        AND COALESCE(JSON_EXTRACT(message.doc, '$.referenced_message.guild_id'), ?4) = ?4
        AND JSON_TYPE(message.doc, '$.referenced_message.id') = 'text'
        AND JSON_EXTRACT(message.doc, '$.message_reference.message_id') = JSON_EXTRACT(message.doc, '$.referenced_message.id')
        AND COALESCE(JSON_TYPE(message.doc, '$.referenced_message.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(message.doc, '$.referenced_message.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(message.doc, '$.referenced_message.redacted'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(message.doc, '$.referenced_message.flags') IS NULL OR (JSON_TYPE(message.doc, '$.referenced_message.flags') = 'integer'
            AND (JSON_EXTRACT(message.doc, '$.referenced_message.flags') & ${nonVisibleLogMessageFlags}) = 0))
        AND LENGTH(${replyName}) BETWEEN 1 AND 100 THEN ${replyName} END AS replyAuthor`;

const readExactMessage = (includeLocation: boolean, navigation = false, reply = false) => `,
message AS (SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?5)
SELECT JSON_EXTRACT(channel.doc, '$.type') AS type,
    CASE WHEN ?8 = 'preview' AND LENGTH(${authorName}) <= 200 THEN ${authorName} END AS author,
    CASE WHEN ?8 = 'preview' AND JSON_TYPE(message.doc, '$.content') = 'text'
        AND LENGTH(JSON_EXTRACT(message.doc, '$.content')) <= ${maxSource} THEN JSON_EXTRACT(message.doc, '$.content') END AS body${includeLocation ? exactLocation : ""}${reply ? replyTitle : ""}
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
    ${navigation ? verifiedNavigationChannel : ""}
    AND (JSON_TYPE(message.doc, '$.flags') IS NULL OR (JSON_TYPE(message.doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(message.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(message.doc, '$.flags') & ${hiddenOrSilent}) = 0))
LIMIT 1`;

function boundedInteger(value: number | undefined, { min, max }: Bounds, fallback: number) {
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

function safeLocationName(value: unknown) {
    if (typeof value !== "string" || value.length > 100 || /[\p{C}\u2028\u2029]/u.test(value)) return "";
    const label = safePreview(value, 60);
    return /\[(?:valeur masquée|lien|spoiler masqué)\]/u.test(label) ? "" : label;
}

function defaultIds(value: string | undefined) {
    return value !== undefined && parseReplyMentionIds(value) ? value : "";
}

export function registerToastNotifications(
    host: Host, defaults: Preferences = {}, allowAlert?: AllowMessageAlert,
    suppressMention?: SuppressMentionAlert, mayNavigate?: () => boolean, streamer?: StreamState
) {
    const { messageCreate } = host.gateway ?? {};
    const { ui, stores } = host;
    if (messageCreate == null || typeof host.on !== "function" || typeof stores?.sql !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.notify !== "function" || typeof host.sleep !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const notify = ui.notify.bind(ui);
    const openUrl = typeof ui.openUrl === "function" ? ui.openUrl.bind(ui) : undefined;
    const sleep = host.sleep.bind(host);
    const sql = stores.sql.bind(stores);
    const notices = new Map<object, () => void>();
    const pending = new Map<string, object>();
    const recent = new Set<string>();
    let active = true;
    let generation = 0;
    let selectedAccount: string | null | undefined;
    let dndAccount: string | undefined;
    let session: { account: string; id: string; } | undefined;

    function setting<T extends boolean | string | number>(type: Setting<T>["type"], title: string, value: T): Setting<T> {
        return { type, title, default: value, onChange: invalidate };
    }
    const settings = host.settings.define({
        toastNotificationsEnabled: {
            ...setting("switch", title, false),
            description: "Les filtres PrivacyShield et Heures calmes s’appliquent aussi aux bannières."
        },
        toastNotificationsStreamer: setting("switch", "Masquer les bannières pendant un partage ou en mode Streamer Midnightcord", defaults.disableInStreamerMode !== false),
        toastNotificationsDnd: setting("switch", "Masquer les bannières quand mon statut est Ne pas déranger", defaults.respectDoNotDisturb === true),
        toastNotificationsTimeout: {
            ...setting("number", "Durée des bannières (1 à 15 secondes)", boundedInteger(defaults.timeout, timeoutBounds, 5)),
            writable: true, ...timeoutBounds
        },
        toastNotificationsMax: {
            ...setting("number", "Nombre maximal de bannières (1 à 5)", boundedInteger(defaults.maxNotifications, maxNoticesBounds, 3)),
            writable: true, ...maxNoticesBounds
        },
        toastNotificationsDirect: setting("switch", "Afficher les messages privés individuels", defaults.directMessages !== false),
        toastNotificationsGroups: setting("switch", "Afficher les messages de groupe privé", defaults.groupMessages !== false),
        toastNotificationsFriends: setting("switch", "Afficher les messages de mes amis dans les serveurs", defaults.friendServerNotifications !== false),
        toastNotificationsIgnoreUsers: setting("text", "Ignorer ces utilisateurs (identifiants Discord)", defaultIds(defaults.ignoreUsers)),
        toastNotificationsChannels: setting("text", "Afficher aussi ces salons de serveur (identifiants Discord)", defaultIds(defaults.notifyFor)),
        toastNotificationsPreview: setting("switch", "Afficher un aperçu du message sur cet appareil", false),
        toastNotificationsContextTitle: setting("switch", "Indiquer le salon dans le titre des bannières avec aperçu", false),
        toastNotificationsReplyTitle: setting("switch", "Indiquer à qui le message répond dans les bannières avec aperçu", false),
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

    function foregroundPlace() {
        if (!active) return;
        try {
            const { currentUserId, channelId, guildId } = where();
            if (isSnowflake(currentUserId) && (selectedAccount === undefined || selectedAccount === currentUserId)) {
                return { currentUserId, channelId, guildId };
            }
        } catch { }
    }

    function foreground(channel?: string) {
        const place = foregroundPlace();
        if (place && (channel === undefined || place.channelId !== channel)) return place.currentUserId;
    }

    function paused(account: string) {
        return (settings.toastNotificationsDnd && dndAccount === account)
            || (settings.toastNotificationsStreamer && streamer?.isStreaming(account) === true);
    }

    function observeStatus(account: string, status?: string) {
        if (status === "dnd") {
            dndAccount = account;
            if (settings.toastNotificationsDnd) invalidate();
        } else if (status === "online" || status === "idle" || status === "invisible" || status === "offline") {
            dndAccount = undefined;
        }
    }

    // SESSIONS_REPLACE has no user ID. Only trust a list containing this account's READY session.
    function observeSessions(rows?: Session[]) {
        if (!session || session.account !== foreground() || !Array.isArray(rows)) return;
        const own = rows.find(row => row?.session_id === session?.id);
        if (own) observeStatus(session.account, rows.find(row => row?.session_id === "all")?.status ?? own.status);
    }

    async function openDestination(destination: Destination, currentNotice: () => boolean) {
        const { scope, id, author, type } = destination;
        const origin = foregroundPlace();
        const allowed = () => {
            const place = foregroundPlace();
            return currentNotice() && settings.toastNotificationsEnabled === true && origin?.currentUserId === scope.accountId
                && place?.currentUserId === scope.accountId && place.channelId === origin.channelId && place.guildId === origin.guildId
                && !paused(scope.accountId) && (mayNavigate?.() ?? true);
        };
        try {
            if (!openUrl || !allowed()) return;
            const source = await readCached(scope, id, author, { navigation: true });
            if (source?.type !== type || !allowed()) return;
            openUrl(`discord://-/channels/${scope.guildId ?? "@me"}/${scope.channelId}`);
        } catch { }
    }

    function display(title: string, body: string, destination?: Destination) {
        const durationMs = boundedInteger(settings.toastNotificationsTimeout, timeoutBounds, 5) * 1_000;
        const max = boundedInteger(settings.toastNotificationsMax, maxNoticesBounds, 3);
        while (notices.size >= max) dismiss(notices.keys().next().value!);
        try {
            const key = {};
            const version = generation;
            let pressed = false;
            const currentNotice = () => generation === version && notices.has(key);
            notices.set(key, notify({
                title, body, durationMs,
                ...(openUrl && destination && {
                    onPress() {
                        if (pressed || !currentNotice()) return;
                        pressed = true;
                        void openDestination(destination, currentNotice).finally(() => dismiss(key));
                    }
                })
            }));
            void sleep(durationMs).then(() => notices.delete(key), () => dismiss(key));
        } catch { }
    }

    async function readCached(scope: MessageLogPlace, id: string, author: string, { preview, location, navigation, reply }: CacheRead) {
        const args = logScopeArgs(scope, true);
        if (!args) return;
        const parameters = [...args, logCacheKey(scope.channelId, id), id, author, preview ? "preview" : ""];
        const channelScope = scope.guildId === null ? verifiedPrivateLogChannel : verifiedLogChannel;
        if (location && scope.guildId !== null) {
            try {
                const rows = await sql<Cached>(channelScope + readExactMessage(true, false, reply), ...parameters,
                    scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId));
                return rows.length === 1 ? rows[0] : undefined;
            } catch {
                // Older caches can still provide the original banner without location metadata.
            }
        }
        const rows = await sql<Cached>(channelScope + readExactMessage(false, navigation, reply), ...parameters);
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
        if (!owner || owner === authorId || !ignored || ignored.has(authorId) || !channels || paused(owner)) return;
        const guildMatch = guild != null && channels.has(channel);
        const friends = guild != null && settings.toastNotificationsFriends === true;
        if (guild == null ? !settings.toastNotificationsDirect && !settings.toastNotificationsGroups : !guildMatch && !friends) return;

        const key = owner + ":" + id;
        if (recent.has(key) || pending.has(key) || pending.size >= maxPending) return;
        const ticket = {};
        const version = generation;
        pending.set(key, ticket);
        const current = () => version === generation && pending.get(key) === ticket
            && settings.toastNotificationsEnabled === true && foreground(channel) === owner && !paused(owner);
        const include = settings.toastNotificationsPreview === true;
        const includeLocation = include && guild != null && settings.toastNotificationsContextTitle === true;
        const options = { preview: include, location: includeLocation, reply: include && type === 19 && settings.toastNotificationsReplyTitle === true };
        const scope = { accountId: owner, guildId: guild ?? null, channelId: channel };
        try {
            if (friends && !guildMatch) {
                const approved = await readCachedFriends({ sql }, owner, [authorId]);
                if (!current() || !approved.has(authorId)) return;
            }
            let message = await readCached(scope, id, authorId, options);
            if (!message && current()) {
                await sleep(messageLogCacheRetryMs);
                if (current()) message = await readCached(scope, id, authorId, options);
            }
            if (!current() || !message) return;

            const { type, author, body } = message;
            if (typeof type !== "number") return;
            const source = contextLabel.get(type);
            if (!source || (type === 1 && !settings.toastNotificationsDirect) || (type === 3 && !settings.toastNotificationsGroups)) return;
            if (suppressMention && (await suppressMention(scope, id, authorId, type) || !current())) return;
            if (allowAlert?.(owner, authorId, id) === false) return;
            recent.add(key);
            if (recent.size > maxRecent) recent.delete(recent.values().next().value!);
            const preview = include && settings.toastNotificationsPreview === true ? safePreview(body, 180) : "";
            const label = preview && safePreview(author, 60);
            const channelLabel = preview && includeLocation && settings.toastNotificationsContextTitle === true ? safeLocationName(message.channelName) : "";
            const guildLabel = channelLabel ? safeLocationName(message.guildName) : "";
            const recipient = label && options.reply && settings.toastNotificationsReplyTitle === true && safeLocationName(message.replyAuthor);
            const sender = recipient ? label + " répond à " + recipient : label;
            display([source, sender, channelLabel && "#" + channelLabel, guildLabel].filter(Boolean).join(" · "), preview || "Discord",
                { scope, id, author: authorId, type });
        } catch { }
        finally { if (pending.get(key) === ticket) pending.delete(key); }
    }

    const { presenceUpdate, ready, sessionsReplace } = host.gateway ?? {};
    if (presenceUpdate != null) host.hook?.<Presence>(presenceUpdate, {
        after(event, ok) {
            const id = event?.user?.id;
            if (ok === true && isSnowflake(id) && id === foreground()) observeStatus(id, event.status);
        }
    });
    if (ready != null) host.hook?.<Presence>(ready, {
        after(event, ok) {
            const id = event?.user?.id;
            if (!ok || !isSnowflake(id) || id !== foreground()) return;
            session = undefined;
            if (typeof event.session_id !== "string" || !event.session_id || event.session_id === "all") return;
            session = { account: id, id: event.session_id };
            observeSessions(event.sessions);
        }
    });
    if (sessionsReplace != null) host.hook?.<Session[]>(sessionsReplace, {
        after(rows, ok) { if (ok === true) observeSessions(rows); }
    });
    const unsubscribe = streamer?.onStreamerChange(() => {
        const account = foreground();
        if (account && paused(account)) invalidate();
    });
    host.onAccountSwitch(id => {
        selectedAccount = isSnowflake(id) ? id : null;
        dndAccount = session = undefined;
        invalidate();
        recent.clear();
    });
    host.onUnload(() => { active = false; unsubscribe?.(); invalidate(); recent.clear(); });
    try { host.on(messageCreate, message => { void receive(message); }); } catch { return; }
    return { title: "ToastNotifications", description: "Affiche des bannières réglables pour les DM et les salons sélectionnés." };
}
