/*
 * Midnightcord port of the MessageNotifier plugin.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPortableMessageNotifierUsers, isSnowflake } from "./portable-settings.mjs";
import type { AllowMessageAlert } from "./quiet-hours-alerts.mts";
import type { SuppressMentionAlert } from "./smart-ping-filters.mts";

type Settings = { readonly messageNotifierEnabled: boolean; readonly messageNotifierUsers: string; };
type Incoming = {
    id?: unknown;
    type?: unknown;
    channel_id?: unknown;
    guild_id?: unknown;
    author?: { id?: unknown; global_name?: unknown; username?: unknown; };
};
type Location = { channelName?: unknown; guildName?: unknown; channelKind?: unknown; };

interface Host {
    settings: { define(schema: {
        messageNotifierEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        messageNotifierUsers: { type: "text"; title: string; default: string; onChange(): void; };
    }): Settings; };
    gateway?: { messageCreate?: unknown; };
    on?(signal: unknown, handler: (message: Incoming) => void): void;
    stores?: { sql<Row>(query: string, ...args: string[]): Promise<Row[]>; };
    ui: {
        currentPlace?(): { channelId: string | null; guildId: string | null; currentUserId: string | null; };
        notify?(options: { title: string; body: string; onPress(): void; }): () => void;
        openUrl?(url: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxNotifications = 5;
// IDs and names only, scoped to the cache of the account in front.
const visibleMessageQuery = `
SELECT
    CASE WHEN json_valid(CAST(c.v AS TEXT)) THEN json_extract(CAST(c.v AS TEXT), '$.type') END AS channelKind,
    CASE WHEN json_valid(CAST(c.v AS TEXT))
        THEN substr(json_extract(CAST(c.v AS TEXT), '$.name'), 1, 100) END AS channelName,
    (SELECT substr(COALESCE(json_extract(CAST(v AS TEXT), '$.properties.name'),
        json_extract(CAST(v AS TEXT), '$.name')), 1, 100)
        FROM guilds WHERE k = ?3 AND json_valid(CAST(v AS TEXT)) LIMIT 1) AS guildName
FROM messages m JOIN channels c ON c.k = ?2
WHERE m.k = ?1 AND json_valid(CAST(m.v AS TEXT))
    AND CAST(json_extract(CAST(m.v AS TEXT), '$.author.id') AS TEXT) = ?4
    AND EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND json_valid(CAST(v AS TEXT))
        AND CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) = ?5)
LIMIT 1`;

function label(value: unknown) {
    return typeof value === "string" ? value.slice(0, 100).replace(/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF]/gu, " ").trim() : "";
}

export function registerMessageNotifier(host: Host, defaults: { enabled?: boolean; users?: string; } = {},
    allowAlert?: AllowMessageAlert, suppressMention?: SuppressMentionAlert) {
    const { messageCreate } = host.gateway ?? {};
    const { ui } = host;
    if (!messageCreate || typeof host.on !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.notify !== "function" || typeof ui.openUrl !== "function"
        || typeof host.stores?.sql !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const stores = host.stores;
    const currentPlace = ui.currentPlace.bind(ui);
    const notify = ui.notify.bind(ui);
    const openUrl = ui.openUrl.bind(ui);
    const visible = new Map<string, () => void>();
    const pending = new Set<string>();
    let active = true;
    let generation = 0;
    let account: string | null | undefined;
    let allowedSource: unknown;
    let allowed = new Set<string>();
    const settings = host.settings.define({
        messageNotifierEnabled: {
            type: "switch", title: "Notifications des personnes sélectionnées", default: defaults.enabled === true, onChange: invalidate
        },
        messageNotifierUsers: {
            type: "text", title: "Identifiants Discord séparés par des virgules",
            default: isPortableMessageNotifierUsers(defaults.users) ? defaults.users : "", onChange: invalidate
        }
    });

    function dismiss(id: string) {
        const close = visible.get(id);
        visible.delete(id);
        try { close?.(); } catch { }
    }

    function invalidate() {
        generation++;
        for (const id of visible.keys()) dismiss(id);
    }

    function canNotify(authorId: string) {
        if (!active || settings.messageNotifierEnabled !== true) return false;
        const source = settings.messageNotifierUsers;
        if (source !== allowedSource) {
            allowedSource = source;
            allowed = new Set(isPortableMessageNotifierUsers(source) ? source.split(",").map(id => id.trim()) : []);
        }
        return allowed.has(authorId);
    }

    function getPlace() {
        try {
            const place = currentPlace();
            const user = place?.currentUserId;
            if (!isSnowflake(place?.channelId) || !isSnowflake(user) || (account !== undefined && user !== account)) return;
            return { channelId: place.channelId, account: user };
        } catch { }
    }

    async function readLocation(id: string, channel: string, guild: string | null, author: string, currentAccount: string) {
        const paddedChannel = channel.padStart(20, "0");
        const messageKey = paddedChannel + ":" + id.padStart(20, "0");
        const channelKey = (guild ?? "0").padStart(20, "0") + ":" + paddedChannel;
        try {
            const [location] = await stores.sql<Location>(visibleMessageQuery, messageKey, channelKey, guild ?? "", author, currentAccount);
            return location;
        } catch { }
    }

    async function receive(message: Incoming) {
        const { id, type, author, channel_id: channel, guild_id: guild } = message ?? {};
        const authorId = author?.id;
        if (type !== 0 || !isSnowflake(id) || !isSnowflake(authorId) || !isSnowflake(channel)
            || guild != null && !isSnowflake(guild) || !canNotify(authorId)
            || visible.has(id) || pending.has(id) || pending.size >= maxNotifications) return;
        const start = getPlace();
        if (!start || start.channelId === channel) return;
        const token = generation;
        const username = label(author?.global_name) || label(author?.username) || "Utilisateur Discord";
        const guildId = guild ?? null;
        const current = () => {
            const latest = getPlace();
            return canNotify(authorId) && token === generation && latest?.account === start.account && latest.channelId !== channel;
        };
        pending.add(id);
        try {
            const location = await readLocation(id, channel, guildId, authorId, start.account);
            if (!location || !current()) return;
            if (suppressMention && (await suppressMention({ accountId: start.account, guildId, channelId: channel }, id, authorId, location.channelKind) || !current())) return;
            if (allowAlert?.(start.account, authorId, id) === false) return;
            const channelName = label(location.channelName);
            const guildName = label(location.guildName);
            const destination = guildName && channelName ? `${guildName} #${channelName}` : channelName;
            const body = destination ? "Ouvrir " + destination : guildId ? "Ouvrir le salon" : "Ouvrir la conversation";
            const close = notify({
                title: `${username} a envoyé un message`,
                body,
                onPress() {
                    if (!visible.has(id) || !canNotify(authorId) || token !== generation) return;
                    const selected = getPlace();
                    if (!selected || selected.account !== start.account) return;
                    dismiss(id);
                    try { openUrl(`discord://-/channels/${guildId ?? "@me"}/${channel}/${id}`); } catch { }
                }
            });
            visible.set(id, close);
            if (visible.size > maxNotifications) dismiss(visible.keys().next().value!);
        } catch { }
        finally { pending.delete(id); }
    }

    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => { active = false; invalidate(); });
    try { host.on(messageCreate, message => { void receive(message); }); } catch { return; }
    return { title: "MessageNotifier", description: "Affiche une notification locale pour les contacts choisis." };
}
