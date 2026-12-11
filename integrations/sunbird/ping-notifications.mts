/*
 * Midnightcord port of the mention and DM alerts from PingNotifications by smuki.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Incoming = { id?: unknown; channel_id?: unknown; guild_id?: unknown; author?: { id?: unknown; }; };
type Place = { currentUserId: string | null; channelId: string | null; };
type Match = { type?: unknown; mentioned?: unknown; };
type Settings = {
    pingNotificationsEnabled: boolean;
    pingNotificationsMentions: boolean;
    pingNotificationsDms: boolean;
    pingNotificationsShowInActive: boolean;
    pingNotificationsIgnoreMuted: boolean;
};
type Switch = { type: "switch"; title: string; default: boolean; description?: string; onChange(): void; };
interface Host {
    settings: { define(schema: Record<keyof Settings, Switch>): Settings; };
    gateway?: { messageCreate?: unknown; };
    on?(signal: unknown, handler: (message: Incoming) => void): void;
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        notify?(options: { title: string; body: string; durationMs?: number; }): () => void;
    };
}

const title = "Notifications de mentions et de DM";
const maxPending = 8;
const maxRecent = 256;
const maxNotices = 4;
const notificationDuration = 6_000;
const hiddenChannel = 1 << 17;
const hiddenOrSilentMessage = (1 << 6) | (1 << 7) | (1 << 12);

// Select only the flags, channel type and explicit mention match of an exact known message.
const findAlert = `
WITH messages_in_cache AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM messages WHERE k = ?1
), channels_in_cache AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM channels WHERE k = ?2
)
SELECT json_extract(channel.doc, '$.type') AS type,
    EXISTS (SELECT 1 FROM json_each(CASE WHEN json_type(message.doc, '$.mentions') = 'array'
        AND json_array_length(message.doc, '$.mentions') <= 100 THEN json_extract(message.doc, '$.mentions') END) AS mention
        WHERE json_extract(CASE WHEN mention.type = 'object' THEN mention.value END, '$.id') = ?7) AS mentioned
FROM messages_in_cache AS message CROSS JOIN channels_in_cache AS channel
WHERE CAST(json_extract(message.doc, '$.id') AS TEXT) = ?3
    AND CAST(json_extract(message.doc, '$.channel_id') AS TEXT) = ?4
    AND CAST(json_extract(message.doc, '$.author.id') AS TEXT) = ?6
    AND CAST(json_extract(channel.doc, '$.id') AS TEXT) = ?4
    AND json_type(message.doc, '$.type') = 'integer' AND json_extract(message.doc, '$.type') IN (0, 19)
    AND json_type(channel.doc, '$.type') = 'integer'
    AND COALESCE(json_type(message.doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(json_type(message.doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(json_type(message.doc, '$.redacted'), 'null') IN ('null', 'false')
    AND (json_type(message.doc, '$.flags') IS NULL OR (json_type(message.doc, '$.flags') = 'integer'
        AND json_extract(message.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(message.doc, '$.flags') & ${hiddenOrSilentMessage}) = 0))
    AND (json_type(channel.doc, '$.flags') IS NULL OR (json_type(channel.doc, '$.flags') = 'integer'
        AND json_extract(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(channel.doc, '$.flags') & ${hiddenChannel}) = 0))
    AND COALESCE(json_type(channel.doc, '$.is_message_request'), 'false') = 'false'
    AND COALESCE(json_type(channel.doc, '$.is_spam'), 'false') = 'false'
    AND NOT (json_extract(channel.doc, '$.type') IN (10, 11, 12)
        AND COALESCE(json_type(channel.doc, '$.member.muted'), 'false') = 'true'
        AND (json_type(channel.doc, '$.member.user_id') IS NULL OR json_extract(channel.doc, '$.member.user_id') = ?7))
    AND ((?5 = '' AND json_extract(channel.doc, '$.type') IN (1, 3) AND json_extract(channel.doc, '$.guild_id') IS NULL)
        OR (?5 <> '' AND json_extract(channel.doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13, 15, 16)
            AND (json_type(channel.doc, '$.guild_id') IS NULL OR CAST(json_extract(channel.doc, '$.guild_id') AS TEXT) = ?5)))
    AND (json_extract(message.doc, '$.guild_id') IS NULL OR CAST(json_extract(message.doc, '$.guild_id') AS TEXT) = ?5)
    AND EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
        THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?7)
LIMIT 1`;

const sources = {
    dm: "Dans tes messages privés.",
    group: "Dans un groupe de DM.",
    guild: "Dans un salon de serveur."
};

export function registerPingNotifications(host: Host, defaults: {
    enabled?: boolean; mentions?: boolean; dms?: boolean; showInActive?: boolean; ignoreMuted?: boolean;
} = {}) {
    const { messageCreate } = host.gateway ?? {};
    const { ui, stores } = host;
    if (!messageCreate || typeof host.on !== "function" || typeof stores?.sql !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.notify !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const notify = ui.notify.bind(ui);
    const sql = stores.sql.bind(stores);
    const pending = new Map<string, object>();
    const recent = new Set<string>();
    const notices = new Map<string, () => void>();
    let active = true;
    let generation = 0;
    let account: string | null | undefined;
    const settings = host.settings.define({
        pingNotificationsEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: invalidate },
        pingNotificationsMentions: { type: "switch", title: "Alerter pour les mentions directes", default: defaults.mentions !== false, onChange: invalidate },
        pingNotificationsDms: { type: "switch", title: "Alerter pour les messages privés et de groupe", default: defaults.dms !== false, onChange: invalidate },
        pingNotificationsShowInActive: { type: "switch", title: "Alerter aussi dans le salon actuellement ouvert", default: defaults.showInActive === true, onChange: invalidate },
        pingNotificationsIgnoreMuted: {
            type: "switch", title: "Exiger la vérification des sourdines et du statut Discord", default: defaults.ignoreMuted !== false, onChange: invalidate,
            description: "Désactive ce filtre pour autoriser les alertes supplémentaires sur cette version de Sunbird."
        }
    });

    function dismiss(key: string) {
        const close = notices.get(key);
        notices.delete(key);
        try { close?.(); } catch { }
    }

    function invalidate() {
        generation++;
        pending.clear();
        for (const key of notices.keys()) dismiss(key);
    }

    function foreground(channel: string) {
        if (!active || settings.pingNotificationsEnabled !== true || settings.pingNotificationsIgnoreMuted !== false
            || (!settings.pingNotificationsMentions && !settings.pingNotificationsDms)) return;
        try {
            const place = getPlace();
            if (!isSnowflake(place?.currentUserId) || (account !== undefined && account !== place.currentUserId)
                || (place.channelId !== null && !isSnowflake(place.channelId))
                || (settings.pingNotificationsShowInActive !== true && place.channelId === channel)) return;
            return place.currentUserId;
        } catch { }
    }

    async function receive(event: Incoming) {
        const { id, channel_id: channel, guild_id: guild, author } = event ?? {};
        const authorId = author?.id;
        if (!isSnowflake(id) || !isSnowflake(channel) || !isSnowflake(authorId) || (guild != null && !isSnowflake(guild))) return;
        const owner = foreground(channel);
        if (!owner || owner === authorId) return;
        const key = owner + ":" + id;
        if (recent.has(key) || pending.has(key) || pending.size >= maxPending) return;
        const ticket = {};
        const then = generation;
        pending.set(key, ticket);
        const paddedChannel = channel.padStart(20, "0");
        const messageKey = paddedChannel + ":" + id.padStart(20, "0");
        const channelKey = (guild ?? "0").padStart(20, "0") + ":" + paddedChannel;
        try {
            const rows = await sql<Match>(findAlert, messageKey, channelKey, id, channel, guild ?? "", authorId, owner);
            if (generation !== then || foreground(channel) !== owner || pending.get(key) !== ticket || rows.length !== 1) return;
            const { type, mentioned } = rows[0];
            const direct = mentioned === 1 && settings.pingNotificationsMentions === true;
            const dm = type === 1 || type === 3;
            if (!direct && !(dm && settings.pingNotificationsDms === true)) return;
            const close = notify({
                title: direct ? "Nouvelle mention Discord" : "Nouveau message privé Discord",
                body: type === 1 ? sources.dm : type === 3 ? sources.group : sources.guild,
                durationMs: notificationDuration
            });
            if (generation !== then || foreground(channel) !== owner) {
                try { close(); } catch { }
                return;
            }
            recent.add(key);
            notices.set(key, close);
            if (recent.size > maxRecent) recent.delete(recent.keys().next().value!);
            if (notices.size > maxNotices) dismiss(notices.keys().next().value!);
        } catch { }
        finally { if (pending.get(key) === ticket) pending.delete(key); }
    }

    host.onAccountSwitch(id => { account = isSnowflake(id) ? id : null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); recent.clear(); });
    try { host.on(messageCreate, message => { void receive(message); }); } catch { return; }
    return { title, description: "Affiche des alertes locales pour les mentions directes et les messages privés." };
}
