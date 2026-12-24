/*
 * Midnightcord port of TypingTweaks by zt, sadan and MrDiamond.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logScopeArgs, sameLogScope, type MessageLogScope, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";
import { safeProfileName } from "./save-profile-fields.mts";

type Preferences = Partial<Record<"enabled" | "showAvatars" | "showRoleColors" | "alternativeFormatting" | "amITyping", boolean>>;
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Avatar = { svg: string; color: number; uri?: string; radius?: number; };
type Dots = { frames: string[]; frameMs: number; color: number; };
type Rendered = { text: string; color: number; icons: (Avatar | Dots)[]; };
type Decoration = (() => void) & { update(channelId: string): void; };
type ComposerButton = (() => void) & { update?(patch: { label: string; tint: number; }): void; };
type ProfileMenu = { revoke(): void; };
type Person = { id?: string; bot?: boolean; username?: string; global_name?: string; avatar?: string | null; discriminator?: string; };
type Typing = {
    guild_id?: string; channel_id?: string; user_id?: string; timestamp?: number;
    member?: { guild_id?: string; user?: Person; avatar?: string | null; nick?: string; roles?: string[]; };
};
type Typer = { id: string; end: number; name: string; uri?: string; color?: number; };
type Room = { scope: MessageLogScope; users: Map<string, Typer>; };
type Verified = { id: string; color: number | null; };

interface Host {
    platform?: string;
    ui: {
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
        addChannelDecoration?(options: { side: "end"; render(context: { channelId: string; }): Rendered | null; }): Decoration;
        addComposerButton?(options: { label: string; icon: string; tint: number; onPress(): void; }): ComposerButton;
        openUrl?(url: string): void;
        supportsRevocablePageOnClose?: boolean;
        openRevocablePage?(options: {
            title: string; sections: { type: "buttons"; buttons: { label: string; onPress(): void; }[]; }[]; onClose(): void;
        }): ProfileMenu;
    };
    gateway?: {
        typingStart?: unknown; messageCreate?: unknown; relationshipAdd?: unknown; relationshipUpdate?: unknown;
        relationshipRemove?: unknown; ready?: unknown; channelDelete?: unknown; channelUpdate?: unknown;
    };
    stores?: MessageLogStores;
    settings: { define<K extends string>(schema: Partial<Record<K, Switch>>): Readonly<Partial<Record<K, boolean>>>; };
    hook?<T>(signal: unknown, handler: { after(payload: T, ok: boolean): void; }): void;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    sleep?(milliseconds: number): Promise<void>;
}

const maxUsers = 16;
const duration = 10_000;
const defaultColor = 0xffc4c9d0;
const avatarHash = /^(?:a_)?[0-9a-f]{32}(?![\s\S])/;
const fallback = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="7" r="5"/><path d="M3 22a9 9 0 0 1 18 0Z"/></svg>';
const frames = [12, 9, 7, 9, 12, 12].map((_, index, heights) =>
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' + [0, 1, 2].map(n =>
        '<circle cx="' + (5 + n * 7) + '" cy="' + heights[(index + n * 2) % heights.length] + '" r="2.5"/>'
    ).join("") + "</svg>");

// Query only the selected account's exact channel, the relationship in
// question, and the colors assigned to this member by the typing event.
const typingSql = verifiedReplyChannel + `,
relations AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 65536 AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM relationships WHERE k IN (?5, SUBSTR('00000000000000000000' || ?5, -20)) AND EXISTS (SELECT 1 FROM scope)
), allowed AS (
    SELECT ?5 AS id FROM scope CROSS JOIN channel WHERE COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null','false')
        AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'null') IN ('null','false')
        AND (SELECT COUNT(*) FROM relations) <= 1 AND NOT EXISTS (
            SELECT 1 FROM relations WHERE JSON_EXTRACT(doc, '$.id') IS NOT ?5
                OR COALESCE(JSON_EXTRACT(doc, '$.user.id'), ?5) <> ?5
                OR JSON_TYPE(doc, '$.type') IS NOT 'integer' OR JSON_EXTRACT(doc, '$.type') NOT IN (0,1,3,4)
                OR COALESCE(JSON_TYPE(doc, '$.user_ignored'), 'false') <> 'false'
        )
), guild AS (
    SELECT CASE WHEN LENGTH(CAST(v AS BLOB)) <= 1048576 AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM guilds WHERE k = SUBSTR('00000000000000000000' || ?4, -20) AND ?6 <> '[]' AND EXISTS (SELECT 1 FROM allowed)
), roles AS (
    SELECT COALESCE(JSON_EXTRACT(doc, '$.roles'), JSON_EXTRACT(doc, '$.properties.roles')) AS list FROM guild
    WHERE COALESCE(JSON_EXTRACT(doc, '$.id'), JSON_EXTRACT(doc, '$.properties.id')) = ?4
        AND COALESCE(JSON_EXTRACT(doc, '$.properties.id'), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null','false')
), entries AS MATERIALIZED (
    SELECT item.value AS doc FROM roles CROSS JOIN JSON_EACH(roles.list) AS item WHERE item.type = 'object' LIMIT 513
), colors AS (
    SELECT JSON_EXTRACT(doc, '$.id') AS id, JSON_EXTRACT(doc, '$.position') AS pos,
        COALESCE(JSON_EXTRACT(doc, '$.colors.primary_color'), JSON_EXTRACT(doc, '$.color')) AS color
    FROM entries WHERE JSON_EXTRACT(doc, '$.id') IN (SELECT value FROM JSON_EACH(?6))
        AND JSON_EXTRACT(doc, '$.id') <> ?4 AND (SELECT COUNT(*) FROM entries) <= 512
)
SELECT id, (SELECT color FROM colors WHERE TYPEOF(pos) = 'integer' AND pos >= 0
    AND TYPEOF(color) = 'integer' AND color BETWEEN 1 AND 16777215 ORDER BY pos DESC, LENGTH(id), id LIMIT 1) AS color FROM allowed`;

function avatar(id: string, guild: string, member: Typing["member"]) {
    const user = member?.user;
    if (user?.id !== id) return;
    const cdn = "https://cdn.discordapp.com/";
    if (typeof member?.avatar === "string" && avatarHash.test(member.avatar))
        return cdn + "guilds/" + guild + "/users/" + id + "/avatars/" + member.avatar + ".webp?size=32";
    if (typeof user.avatar === "string" && avatarHash.test(user.avatar))
        return cdn + "avatars/" + id + "/" + user.avatar + ".webp?size=32";
    if (user.avatar === null && user.discriminator === "0") return cdn + "embed/avatars/" + (BigInt(id) >> 22n) % 6n + ".png";
    if (user.avatar === null && typeof user.discriminator === "string" && /^\d{4}$/.test(user.discriminator))
        return cdn + "embed/avatars/" + Number(user.discriminator) % 5 + ".png";
}

// Desktop shows either icons or text. Draw the remaining count as paths so
// the avatar row can show "+N" even when system fonts are unavailable.
function remaining(count: number) {
    const digits = ["abcdef", "bc", "abged", "abgcd", "fgbc", "afgcd", "afgecd", "abc", "abcdefg", "abfgcd"];
    const segments = ["M1 1h6", "M7 1v6", "M7 7v6", "M1 13h6", "M1 7v6", "M1 1v6", "M1 7h6"];
    let svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M1 12h6M4 9v6"/>';
    for (const [index, digit] of [...String(count)].entries()) {
        const path = [...digits[Number(digit)]].map(key => segments[key.charCodeAt(0) - 97]).join("");
        svg += '<path transform="translate(' + (10 + 9 * index) + ' 5)" d="' + path + '"/>';
    }
    return svg + "</svg>";
}

export function registerTypingTweaks(host: Host, defaults: Preferences = {}, now = Date.now) {
    const { gateway, ui, stores } = host;
    if (host.platform !== "windows" || gateway?.typingStart == null || gateway.messageCreate == null
        || typeof ui.currentPlace !== "function" || typeof ui.addChannelDecoration !== "function"
        || typeof host.hook !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof stores?.sql !== "function" || typeof host.sleep !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const add = ui.addChannelDecoration.bind(ui);
    const sql = stores.sql.bind(stores);
    const sleep = host.sleep.bind(host);
    let live = true;
    let selected: string | null | undefined;
    let room: Room | undefined;
    let decoration: Decoration | undefined;
    let composer: ComposerButton | undefined;
    let menu: ProfileMenu | undefined;
    function option(title: string, value: boolean): Switch {
        return { type: "switch", title, default: value, onChange: refresh };
    }
    const settings = host.settings.define({
        typingTweaksEnabled: option("Afficher qui écrit dans le salon ouvert", defaults.enabled === true),
        typingTweaksShowAvatars: option("Afficher les avatars", defaults.showAvatars !== false),
        typingTweaksShowRoleColors: option("Colorer les points selon le rôle", defaults.showRoleColors !== false),
        typingTweaksAlternativeFormatting: option("Résumer les groupes avec un compteur", defaults.alternativeFormatting !== false),
        typingTweaksAmITyping: option("Inclure ma saisie si Discord la signale", defaults.amITyping === true),
        ...(ui.openUrl && ui.addComposerButton && ui.openRevocablePage && ui.supportsRevocablePageOnClose && {
            typingTweaksComposer: option("Afficher les profils des personnes qui écrivent dans la barre de saisie", false)
        })
    });

    function foreground(): MessageLogScope | undefined {
        if (!live || !settings.typingTweaksEnabled || !decoration) return;
        try {
            const { currentUserId, channelId, guildId } = place();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (selected === undefined || selected === currentUserId)) return { accountId: currentUserId, channelId, guildId };
        } catch { }
    }
    function dismissMenu() {
        const previous = menu;
        menu = undefined;
        try { previous?.revoke(); } catch { }
    }

    function showProfiles(expected: Room) {
        if (!current(expected) || !ui.openUrl) return;
        const users = typingUsers(expected);
        const visit = (user: Typer) => {
            if (!current(expected) || expected.users.get(user.id) !== user || user.end <= now()) return;
            try { ui.openUrl?.(`https://discord.com/users/${user.id}`); } catch { }
        };
        if (users.length === 1) return visit(users[0]);
        if (!users.length || !ui.openRevocablePage || !ui.supportsRevocablePageOnClose) return;
        dismissMenu();
        try {
            const page = ui.openRevocablePage({
                title: "En train d’écrire",
                sections: [{ type: "buttons", buttons: users.map(user => ({
                    label: user.name, onPress() {
                        if (menu !== page) return;
                        dismissMenu();
                        visit(user);
                    }
                })) }],
                onClose() { if (menu === page) menu = undefined; }
            });
            menu = page;
        } catch { }
    }

    function redraw(channel: string) {
        try { decoration?.update(channel); } catch { }
        dismissMenu();
        const expected = room;
        const row = expected && settings.typingTweaksComposer && render({ channelId: channel });
        if (row && composer?.update) {
            try { composer.update({ label: row.text, tint: row.color }); return; } catch { }
        }
        const previous = composer;
        composer = undefined;
        try { previous?.(); } catch { }
        if (!row || !expected) return;
        try {
            const button = ui.addComposerButton?.({
                label: row.text, tint: row.color, icon: frames[0],
                onPress() { if (button && composer === button) showProfiles(expected); }
            });
            composer = button;
        } catch { }
    }
    function clear() {
        const previous = room;
        room = undefined;
        if (previous) redraw(previous.scope.channelId);
    }
    function remove(id: string) {
        if (!room?.users.delete(id)) return;
        if (room.users.size) redraw(room.scope.channelId);
        else clear();
    }
    function current(expected: Room) {
        if (room !== expected) return false;
        if (sameLogScope(expected.scope, foreground())) return true;
        clear();
        return false;
    }
    async function expire(expected: Room) {
        try {
            while (room === expected) {
                const before = now();
                await sleep(1000);
                if (!current(expected)) return;
                const time = now();
                if (time <= before) return clear();
                for (const user of expected.users.values()) if (user.end <= time) remove(user.id);
            }
        } catch { if (room === expected) clear(); }
    }
    async function verify(expected: Room, user: Typer, roles: string[]) {
        const args = logScopeArgs(expected.scope);
        if (!args) return;
        let result: Verified | undefined;
        try {
            const rows = await sql<Verified>(typingSql, ...args, user.id, JSON.stringify(roles));
            if (rows.length === 1 && rows[0]?.id === user.id) result = rows[0];
        } catch { }
        if (!current(expected) || expected.users.get(user.id) !== user) return;
        if (!result || user.end <= now()) return remove(user.id);
        const color = result.color;
        user.color = settings.typingTweaksShowRoleColors && typeof color === "number" && Number.isInteger(color)
            && color > 0 && color <= 0xffffff ? 0xff000000 + color : defaultColor;
        redraw(expected.scope.channelId);
    }
    function typing(event: Typing) {
        const id = event?.user_id;
        const { member, timestamp } = event ?? {};
        if (!live || !settings.typingTweaksEnabled || !isSnowflake(id) || !isSnowflake(event.channel_id) || !isSnowflake(event.guild_id)
            || (member?.user != null && member.user.id !== id) || member?.user?.bot === true
            || (member?.guild_id != null && member.guild_id !== event.guild_id)
            || typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0) return;
        const time = now(), start = timestamp * 1000;
        const end = Math.min(time, start) + duration;
        if (start > time + 2000 || end <= time) return;
        const here = foreground();
        if (room && !sameLogScope(room.scope, here)) clear();
        if (!here || event.channel_id !== here.channelId || event.guild_id !== here.guildId
            || (id === here.accountId && !settings.typingTweaksAmITyping)) return;
        const fresh = !room;
        room ??= { scope: here, users: new Map() };
        const previous = room.users.get(id);
        if (previous ? previous.end >= end : room.users.size >= maxUsers) return;
        const user: Typer = {
            id, end, name: safeProfileName(member?.nick) || safeProfileName(member?.user?.global_name)
                || safeProfileName(member?.user?.username) || "Quelqu’un",
            uri: settings.typingTweaksShowAvatars ? avatar(id, here.guildId, member) : undefined
        };
        room.users.set(id, user);
        const roles = settings.typingTweaksShowRoleColors && Array.isArray(member?.roles) && member.roles.length <= 512
            && member.roles.every(isSnowflake) ? member.roles : [];
        const expected = room;
        void verify(expected, user, roles);
        if (fresh) void expire(expected);
    }
    function typingUsers(expected: Room) {
        const time = now();
        return [...expected.users.values()].filter(user => user.color !== undefined && user.end > time);
    }
    function render({ channelId }: { channelId: string; }): Rendered | null {
        if (!room || channelId !== room.scope.channelId || !current(room)) return null;
        const users = typingUsers(room);
        if (!users.length) return null;
        const group = users.length > 3;
        const shown = group ? users.slice(0, settings.typingTweaksAlternativeFormatting ? 2 : 0) : users;
        const icons: (Avatar | Dots)[] = [];
        for (const user of shown) {
            const color = user.color ?? defaultColor;
            if (settings.typingTweaksShowAvatars) icons.push({ svg: fallback, color, uri: user.uri, radius: 8 });
            icons.push({ frames, frameMs: 125, color });
        }
        if (!shown.length) return { text: "Plusieurs personnes écrivent", color: defaultColor, icons: [{ frames, frameMs: 125, color: defaultColor }] };
        const extra = users.length - shown.length;
        if (extra) icons.push({ svg: remaining(extra), color: defaultColor });
        const names = shown.map(user => user.name).join(", ");
        const text = names + (extra ? " et " + extra + " autres" : "") + (users.length === 1 ? " écrit" : " écrivent");
        return { text, icons, color: shown[0].color ?? defaultColor };
    }
    function refresh() {
        clear();
        if (live && settings.typingTweaksEnabled) {
            decoration ??= add({ side: "end", render });
        } else {
            decoration?.();
            decoration = undefined;
        }
    }

    host.hook<Typing>(gateway.typingStart, { after(event, ok) { if (ok === true) typing(event); } });
    host.hook<{ channel_id?: string; guild_id?: string; author?: Person; }>(gateway.messageCreate, {
        after(event, ok) {
            if (ok && room && event?.channel_id === room.scope.channelId && event.guild_id === room.scope.guildId
                && isSnowflake(event.author?.id)) remove(event.author.id);
        }
    });
    for (const signal of [gateway.relationshipAdd, gateway.relationshipUpdate, gateway.relationshipRemove, gateway.ready])
        if (signal != null) host.hook(signal, { after(_, ok) { if (ok) clear(); } });
    for (const signal of [gateway.channelDelete, gateway.channelUpdate])
        if (signal != null) host.hook<{ id?: string; }>(signal, { after(event, ok) {
            if (ok && room && event?.id === room.scope.channelId) clear();
        } });
    host.onAccountSwitch(id => { selected = id; clear(); });
    host.onUnload(() => { live = false; refresh(); });
    return { title: "TypingTweaks", description: "Affiche les avatars et les couleurs de rôle quand on écrit dans le salon ouvert du serveur.", refresh };
}
