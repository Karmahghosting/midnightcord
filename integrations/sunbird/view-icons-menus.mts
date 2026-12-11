/*
 * Midnightcord port of the ViewIcons context menus.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Target = "user" | "guild" | "channel";
type Place = { currentUserId: string | null; channelId: string | null; guildId: string | null; };
type MenuContext = {
    target: string; id: string; userId?: string; guildId?: string; channelId?: string; currentUserId: string | null;
};
type Selection = { target: Target; id: string; account: string; guild: string | null; channel: string | null; };
type IconOptions = { format?: string; imgSize?: string; };
type Asset = { label: string; url: string; };

interface Host {
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    ui: {
        addMenuAction?(options: { target: Target; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void; }): (() => void) | void;
        currentPlace?(): Place;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

const cdn = "https://cdn.discordapp.com";
const formats = new Set(["webp", "png", "jpg"]);
const sizes = new Set(["128", "256", "512", "1024", "2048", "4096"]);
const iconHash = /^(?:a_)?[0-9a-f]{32}(?![\s\S])/;
const menuLabels = { user: "Images du profil", guild: "Images du serveur", channel: "Icône du groupe privé" };
const accountMatches = "EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))"
    + " THEN json_extract(CAST(v AS TEXT), '$.id') END = ?1)";
const obfuscatedChannelFlag = 1 << 17;

function jsonDocument() {
    return "CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END";
}

// Fields returned by the host are bounded even when a cached record is malformed.
function imageHash(path: string, alias: string) {
    return "CASE WHEN json_type(doc, '" + path + "') = 'text' AND LENGTH(json_extract(doc, '" + path + "')) BETWEEN 32 AND 34"
        + " THEN json_extract(doc, '" + path + "') END AS " + alias;
}

const userSql = "WITH selected AS (SELECT " + jsonDocument() + " AS doc FROM users WHERE k = ?2 AND " + accountMatches
    + ") SELECT json_type(doc, '$.avatar') AS avatar_type, " + imageHash("$.avatar", "avatar") + ", " + imageHash("$.banner", "banner")
    + ", CASE WHEN json_type(doc, '$.discriminator') = 'text' AND LENGTH(json_extract(doc, '$.discriminator')) <= 4"
    + " THEN json_extract(doc, '$.discriminator') END AS discriminator"
    + " FROM selected WHERE json_extract(doc, '$.id') = ?3 LIMIT 1";

const memberSql = "WITH selected AS (SELECT " + jsonDocument() + " AS doc FROM members WHERE k = ?2 AND " + accountMatches
    + ") SELECT " + imageHash("$.avatar", "avatar") + " FROM selected"
    + " WHERE json_extract(doc, '$.user_id') = ?3"
    + " AND (json_type(doc, '$.guild_id') IS NULL OR json_extract(doc, '$.guild_id') = ?4) LIMIT 1";

const guildSql = "WITH selected AS (SELECT " + jsonDocument() + " AS doc FROM guilds WHERE k = ?2 AND " + accountMatches
    + ") SELECT " + imageHash("$.properties.icon", "icon") + ", " + imageHash("$.properties.banner", "banner")
    + " FROM selected WHERE json_type(doc, '$.properties') = 'object'"
    + " AND (json_type(doc, '$.id') IS NULL OR json_extract(doc, '$.id') = ?3)"
    + " AND (json_type(doc, '$.properties.id') IS NULL OR json_extract(doc, '$.properties.id') = ?3) LIMIT 1";

const groupSql = "WITH selected AS (SELECT " + jsonDocument() + " AS doc FROM channels WHERE k = ?2 AND " + accountMatches
    + ") SELECT " + imageHash("$.icon", "icon") + " FROM selected"
    + " WHERE json_extract(doc, '$.id') = ?3 AND json_extract(doc, '$.type') = 3"
    + " AND COALESCE(json_type(doc, '$.guild_id'), 'null') = 'null'"
    + " AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'"
    + " AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & " + obfuscatedChannelFlag + ") = 0)) LIMIT 1";

function defaultAvatar(id: string, discriminator: unknown) {
    if (discriminator === "0") return cdn + "/embed/avatars/" + String((BigInt(id) >> 22n) % 6n) + ".png";
    if (typeof discriminator === "string" && /^\d{4}(?![\s\S])/.test(discriminator) && discriminator !== "0000") {
        return cdn + "/embed/avatars/" + Number(discriminator) % 5 + ".png";
    }
}

function assetUrl(path: string, hash: unknown, format: string, size: string, animate = true) {
    if (typeof hash !== "string" || !iconHash.test(hash)) return;
    if (hash.startsWith("a_")) {
        return animate ? cdn + "/" + path + "/" + hash + ".webp?size=" + size + "&animated=true" : undefined;
    }
    return cdn + "/" + path + "/" + hash + "." + format + "?size=" + size;
}

function asset(label: string, url: string | undefined) {
    return url ? [{ label, url }] : [];
}

export function registerViewIconsMenus(host: Host, readOptions: () => IconOptions | undefined) {
    const { ui, stores } = host;
    if (typeof ui.addMenuAction !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.choose !== "function" || typeof ui.showSheet !== "function"
        || (typeof ui.copy !== "function" && typeof ui.openUrl !== "function")
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const currentPlace = ui.currentPlace.bind(ui);
    const choose = ui.choose.bind(ui);
    const show = ui.showSheet.bind(ui);
    const sql = stores.sql.bind(stores);
    const copy = ui.copy?.bind(ui);
    const open = ui.openUrl?.bind(ui);
    const removers: (() => void)[] = [];
    let active = true;
    let pending: object | undefined;

    function options() {
        try {
            const value = readOptions();
            if (value) return {
                format: value.format && formats.has(value.format) ? value.format : "webp",
                size: value.imgSize && sizes.has(value.imgSize) ? value.imgSize : "1024"
            };
        } catch { }
    }

    function place() {
        try {
            const value = currentPlace();
            if (isSnowflake(value?.currentUserId) && (value.guildId === null || isSnowflake(value.guildId))
                && (value.channelId === null || isSnowflake(value.channelId))) return value;
        } catch { }
    }

    function select(target: Target, context: MenuContext): Selection | undefined {
        if (!active || target !== context.target || !isSnowflake(context.id) || !isSnowflake(context.currentUserId)) return;
        const where = place();
        if (!where || where.currentUserId !== context.currentUserId) return;
        const id = context.id;
        switch (target) {
            case "user":
                if (context.userId !== id || (context.guildId !== undefined && context.guildId !== where.guildId)
                    || (context.channelId !== undefined && context.channelId !== where.channelId)) return;
                break;
            case "guild":
                if (context.guildId !== id || where.guildId !== id) return;
                break;
            case "channel":
                if (context.channelId !== id || where.channelId !== id || where.guildId !== null || context.guildId != null) return;
                break;
        }
        return { target, id, account: context.currentUserId, channel: where.channelId, guild: where.guildId };
    }

    async function readAssets(selection: Selection, { format, size }: NonNullable<ReturnType<typeof options>>, current: () => boolean): Promise<Asset[]> {
        const { target, id, guild, account } = selection;
        const key = id.padStart(20, "0");
        const url = (prefix: string, hash: unknown, animate = true) => assetUrl(prefix, hash, format, size, animate);
        if (target === "guild") {
            const rows = await sql<{ icon?: unknown; banner?: unknown; }>(guildSql, account, key, id);
            const row = rows.length === 1 ? rows[0] : undefined;
            return row ? [...asset("Icône du serveur", url("icons/" + id, row.icon)),
                ...asset("Bannière du serveur", url("banners/" + id, row.banner))] : [];
        }
        if (target === "channel") {
            const rows = await sql<{ icon?: unknown; }>(groupSql, account, "0".repeat(20) + ":" + key, id);
            return rows.length === 1 ? asset("Icône du groupe privé", url("channel-icons/" + id, rows[0]?.icon, false)) : [];
        }

        const users = await sql<{ avatar?: unknown; avatar_type?: unknown; banner?: unknown; discriminator?: unknown; }>(userSql, account, key, id);
        const row = users.length === 1 ? users[0] : undefined;
        if (!row || !current()) return [];
        const avatar = row.avatar_type === "null" ? defaultAvatar(id, row.discriminator) : url("avatars/" + id, row.avatar);
        const result = [...asset("Avatar global", avatar), ...asset("Bannière du profil", url("banners/" + id, row.banner))];
        if (guild) {
            try {
                const members = await sql<{ avatar?: unknown; }>(memberSql, account, guild.padStart(20, "0") + ":" + key, id, guild);
                if (members.length === 1) result.push(...asset("Avatar dans ce serveur", url("guilds/" + guild + "/users/" + id + "/avatars", members[0]?.avatar)));
            } catch { }
        }
        return result;
    }

    async function pick(selection: Selection, imageOptions: NonNullable<ReturnType<typeof options>>) {
        if (pending) return;
        const ticket = pending = {};
        const current = () => {
            if (!active || pending !== ticket) return false;
            const where = place();
            const latest = options();
            return where?.currentUserId === selection.account && where.guildId === selection.guild && where.channelId === selection.channel
                && latest?.format === imageOptions.format && latest.size === imageOptions.size;
        };
        try {
            if (!current()) return;
            const items = await readAssets(selection, imageOptions, current);
            if (!current()) return;
            if (!items.length) return ui.toast?.("Aucune image disponible dans le cache actif.");
            const index = items.length === 1 ? 0 : await choose({
                title: menuLabels[selection.target], options: items.map(({ label }) => label)
            });
            const item = Number.isInteger(index) && index >= 0 ? items[index] : undefined;
            if (!item || !current()) return;
            const actions = [
                ...(copy ? [{ label: "Copier le lien", run: copy }] : []),
                ...(open ? [{ label: "Ouvrir dans le navigateur", run: open }] : [])
            ];
            const indexAction = await show({
                title: item.label, text: "Choisis ce que tu veux faire avec cette image Discord.",
                options: [...actions.map(({ label }) => label), "Annuler"]
            });
            const action = Number.isInteger(indexAction) && indexAction >= 0 ? actions[indexAction] : undefined;
            if (!action || !current()) return;
            const latest = await readAssets(selection, imageOptions, current);
            if (!current()) return;
            if (!latest.some(candidate => candidate.label === item.label && candidate.url === item.url)) {
                return ui.toast?.("L’image a changé. Rouvre son menu.");
            }
            action.run(item.url);
            if (action.run === copy) ui.toast?.("Lien de l’image copié.");
        } catch {
            if (current()) ui.toast?.("Impossible d’afficher cette image Discord.");
        } finally { if (pending === ticket) pending = undefined; }
    }

    function stop() {
        active = false;
        pending = undefined;
        for (const remove of removers) {
            try { remove(); } catch { }
        }
        removers.length = 0;
    }

    host.onAccountSwitch(() => { pending = undefined; });
    host.onUnload(stop);
    try {
        for (const target of ["user", "guild", "channel"] as const) {
            const remove = ui.addMenuAction({
                target, label: menuLabels[target],
                visible: context => Boolean(select(target, context) && options()),
                onPress(context) {
                    const chosen = select(target, context);
                    const imageOptions = options();
                    if (chosen && imageOptions) void pick(chosen, imageOptions);
                }
            });
            if (typeof remove === "function") removers.push(remove);
        }
    } catch { stop(); return; }

    return true;
}
