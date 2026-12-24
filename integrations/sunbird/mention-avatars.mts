/*
 * Midnightcord port of MentionAvatars by Ven and SerStars.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logScopeArgs, type MessageLogPlace, type MessageLogStores, nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";
import { safeProfileName } from "./save-profile-fields.mts";
import { visibleExpressionSegments } from "./visible-expression-markup.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type User = {
    id?: string; avatar?: unknown; username?: unknown; global_name?: unknown; discriminator?: unknown;
    member?: { guild_id?: unknown; user?: { id?: unknown; }; avatar?: unknown; nick?: unknown; };
};
type Context = Place & { messageId: string; message?: {
    id?: string; channel_id?: string; guild_id?: string | null; type?: number; flags?: number | null;
    content?: string; mentions?: User[]; mention_roles?: string[]; deleted?: boolean; deleted_at?: unknown;
    hidden?: boolean; redacted?: boolean; ephemeral?: boolean;
}; };
type Photo = { label: string; url: string; };
type Entry = { id: string; user?: Photo; };
type Selection = MessageLogPlace & { messageId: string; entries: Entry[]; };
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Section = { type: "image"; title: string; url: string; width: number; height: number; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: { define(schema: { mentionAvatarsEnabled: Switch; mentionAvatarsShowAtSymbol: Switch; }):
        { readonly mentionAvatarsEnabled: boolean; readonly mentionAvatarsShowAtSymbol: boolean; }; };
    discord?: { foregroundUser?(): string | null; };
    stores?: MessageLogStores;
    ui?: {
        currentPlace?(): Place;
        addMessageAction?(options: { label: string; visible(ctx: Context): boolean; onPress(ctx: Context): void; }): () => void;
        supportsPageImages?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): { revoke(): void; };
        toast?(text: string): void;
    };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (event: Change) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Avatars et icônes des mentions";
const cdn = "https://cdn.discordapp.com/";
const hidden = nonVisibleLogMessageFlags | (1 << 3) | (1 << 9) | (1 << 13) | (1 << 17) | (1 << 19);
const limit = 12;

// Resolve only verified role references in the current guild, after the click.
// No fallback HTTP request when the guild or its icons are absent from cache.
const rolesSql = verifiedReplyChannel + `,
guild AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 1048576 AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM guilds WHERE k = SUBSTR('00000000000000000000' || ?4, -20) AND EXISTS (SELECT 1 FROM scope)
), roles AS (
    SELECT CASE WHEN JSON_TYPE(doc, '$.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.roles')
        WHEN JSON_TYPE(doc, '$.properties.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.properties.roles') END AS list
    FROM guild WHERE COALESCE(JSON_EXTRACT(doc, '$.id'), JSON_EXTRACT(doc, '$.properties.id')) = ?4
        AND COALESCE(JSON_EXTRACT(doc, '$.properties.id'), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null','false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null','false')
), entries AS MATERIALIZED (
    SELECT CASE WHEN item.type = 'object' THEN item.value END AS doc FROM roles CROSS JOIN JSON_EACH(roles.list) AS item LIMIT 513
)
SELECT JSON_EXTRACT(doc, '$.id') AS id, JSON_EXTRACT(doc, '$.name') AS name, JSON_EXTRACT(doc, '$.icon') AS icon
FROM entries WHERE (SELECT COUNT(*) FROM entries) <= 512 AND JSON_EXTRACT(doc, '$.id') IN (SELECT value FROM JSON_EACH(?5))
GROUP BY JSON_EXTRACT(doc, '$.id') HAVING COUNT(*) = 1`;

function memberPhoto(guild: string | null, id: string, user: User) {
    const member = user.member;
    if (!guild || !member || (member.guild_id != null && member.guild_id !== guild)
        || (member.user != null && member.user.id !== id)
        || typeof member.avatar !== "string" || !/^(?:a_)?[a-f0-9]{32}(?![\s\S])/.test(member.avatar)) return;
    return {
        url: cdn + "guilds/" + guild + "/users/" + id + "/avatars/" + member.avatar + ".webp?size=128",
        label: safeProfileName(member.nick)
    };
}

function avatar(id: string, user: User) {
    if (typeof user.avatar === "string" && /^(?:a_)?[a-f0-9]{32}(?![\s\S])/.test(user.avatar))
        return cdn + "avatars/" + id + "/" + user.avatar + ".webp?size=128";
    if (user.avatar !== null) return;
    if (user.discriminator === "0") return cdn + "embed/avatars/" + (BigInt(id) >> 22n) % 6n + ".png";
    if (typeof user.discriminator === "string" && /^\d{4}(?![\s\S])/.test(user.discriminator) && user.discriminator !== "0000")
        return cdn + "embed/avatars/" + Number(user.discriminator) % 5 + ".png";
}

function* visibleMentions(content: string) {
    for (const part of visibleExpressionSegments(content)) yield* part.matchAll(/<@([!&]?)([1-9]\d{16,19})>/g);
}

function mentions(row: NonNullable<Context["message"]>, guildId: string | null, hasCache: boolean) {
    const { content, flags } = row;
    if (row.deleted || row.deleted_at != null || row.redacted || row.hidden || row.ephemeral
        || (row.type !== undefined && row.type !== 0 && row.type !== 19)
        || (flags != null && (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff || (flags & hidden)))
        || typeof content !== "string" || content.length > 4000 || !content.includes("<@")
        || /[\p{Cf}\p{Surrogate}]/u.test(content)) return [];
    const users = Array.isArray(row.mentions) && row.mentions.length <= 100 ? row.mentions : [];
    const roles = guildId && hasCache && Array.isArray(row.mention_roles) && row.mention_roles.length <= 100 ? row.mention_roles : [];
    const entries = new Map<string, Entry>();
    for (const match of visibleMentions(content)) {
        const id = match[2];
        if (!isSnowflake(id) || entries.has(id)) continue;
        if (match[1] === "&") {
            if (id !== guildId && roles.includes(id)) entries.set(id, { id });
        } else {
            const matches = users.filter(item => item?.id === id);
            if (matches.length !== 1) continue;
            const user = matches[0];
            const profile = row.guild_id === guildId ? memberPhoto(guildId, id, user) : undefined;
            const url = profile?.url ?? avatar(id, user);
            const label = profile?.label ?? safeProfileName(user.global_name) ?? safeProfileName(user.username);
            if (url && label) entries.set(id, { id, user: { url, label } });
        }
        if (entries.size === limit) break;
    }
    return [...entries.values()];
}

async function roleIcons(stores: MessageLogStores, view: Selection, ids: string[]) {
    const result = new Map<string, Photo>();
    const args = logScopeArgs(view);
    if (!args || !ids.length) return result;
    const rows = await stores.sql<{ id: string; name: unknown; icon: unknown; }>(rolesSql, ...args, JSON.stringify(ids));
    if (!Array.isArray(rows) || rows.length > ids.length) return result;
    for (const row of rows) {
        const label = safeProfileName(row?.name);
        if (!label || !ids.includes(row.id) || typeof row.icon !== "string" || !/^[a-f0-9]{32}(?![\s\S])/.test(row.icon)) continue;
        result.set(row.id, { url: cdn + "role-icons/" + row.id + "/" + row.icon + ".webp?size=128", label });
    }
    return result;
}

export function registerMentionAvatars(host: Host, defaults: { enabled?: boolean; showAtSymbol?: boolean; } = {}) {
    const { ui, discord, gateway, stores } = host;
    if (typeof ui?.currentPlace !== "function" || typeof ui.addMessageAction !== "function" || ui.supportsPageImages !== true
        || typeof ui.openRevocablePage !== "function" || ui.supportsRevocablePageOnClose !== true
        || typeof discord?.foregroundUser !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.on !== "function"
        || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;
    const place = ui.currentPlace.bind(ui);
    const foreground = discord.foregroundUser.bind(discord);
    const open = ui.openRevocablePage.bind(ui);
    let account: string | null | undefined;
    let active = true;
    let offered: Selection | undefined;
    let selected: Selection | undefined;
    let page: { revoke(): void; } | undefined;
    const settings = host.settings.define({
        mentionAvatarsEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: reset },
        mentionAvatarsShowAtSymbol: { type: "switch", title: "Afficher @ devant les noms dans la galerie",
            default: defaults.showAtSymbol !== false, onChange: reset }
    });

    function reset() {
        offered = selected = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function scope(): MessageLogPlace | undefined {
        if (!active || settings.mentionAvatarsEnabled !== true) return;
        try {
            const { currentUserId: accountId, channelId, guildId = null } = place();
            if (isSnowflake(accountId) && isSnowflake(channelId) && (guildId === null || isSnowflake(guildId))
                && foreground() === accountId && (account === undefined || account === accountId)) return { accountId, channelId, guildId };
        } catch { }
    }

    function select(ctx: Context): Selection | undefined {
        const here = scope();
        const { messageId, message } = ctx;
        if (!here || ctx.currentUserId !== here.accountId || ctx.channelId !== here.channelId
            || (ctx.guildId != null && ctx.guildId !== here.guildId) || !isSnowflake(messageId)
            || message?.id !== messageId || message.channel_id !== here.channelId
            || (message.guild_id != null && message.guild_id !== here.guildId)) return;
        const entries = mentions(message, here.guildId, typeof stores?.sql === "function");
        if (entries.length) return { ...here, messageId, entries };
    }

    function current(view: Selection) {
        const here = scope();
        return selected === view && here?.accountId === view.accountId && here.channelId === view.channelId && here.guildId === view.guildId;
    }

    async function show(view: Selection) {
        reset();
        selected = view;
        const ids = view.entries.filter(entry => !entry.user).map(entry => entry.id);
        let roles = new Map<string, Photo>();
        if (ids.length && stores) {
            try { roles = await roleIcons(stores, view, ids); } catch { }
        }
        if (!current(view)) return;
        const sections: Section[] = [];
        for (const entry of view.entries) {
            const photo = entry.user ?? roles.get(entry.id);
            if (!photo) continue;
            const prefix = (entry.user ? "" : "Rôle · ") + (settings.mentionAvatarsShowAtSymbol === true ? "@" : "");
            sections.push({ type: "image", title: prefix + photo.label, url: photo.url, width: 96, height: 96 });
        }
        if (!sections.length) {
            selected = undefined;
            return ui?.toast?.("Aucune icône de rôle disponible dans le cache de ce serveur.");
        }
        try {
            const handle = open({ title, sections, onClose() { if (selected === view) { selected = undefined; page = undefined; } } });
            if (current(view)) page = handle;
            else handle.revoke();
        } catch { if (selected === view) reset(); }
    }

    function changed(event: Change) {
        const matches = (view?: Selection) => view && event?.channel_id === view.channelId
            && (event.guild_id == null || event.guild_id === view.guildId)
            && (event.id === view.messageId || (Array.isArray(event.ids) && (event.ids.length > 100 || event.ids.includes(view.messageId))));
        if (matches(offered)) offered = undefined;
        if (matches(selected)) reset();
    }

    const remove = ui.addMessageAction({
        label: title,
        visible(ctx) { offered = select(ctx); return !!offered; },
        onPress(ctx) {
            const before = offered;
            offered = undefined;
            if (!before) return;
            const after = select(ctx);
            if (after && JSON.stringify(before) === JSON.stringify(after)) void show(after);
        }
    });
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(id => { account = id; reset(); });
    host.onUnload(() => { active = false; reset(); remove(); });
    return { title: "MentionAvatars", description: "Ouvre sur demande les avatars et icônes de rôle des douze premières mentions disponibles." };
}
