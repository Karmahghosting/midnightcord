/*
 * Midnightcord port of the ViewRawVariant context menus.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Target = "user" | "channel" | "guild";
type Place = { currentUserId: string | null; channelId: string | null; guildId: string | null; };
type MenuContext = {
    target: string; id: string; userId?: string; channelId?: string; guildId?: string; currentUserId: string | null;
};
type Selection = { target: Target; id: string; account: string; channel: string | null; guild: string | null; };
type Section = { type: "code"; text: string; highlight: true; } | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Page = { revoke(): void; };
type Row = Record<string, unknown>;

interface Host {
    settings: { define(schema: { viewRawVariantEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly viewRawVariantEnabled: boolean; }; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    ui: {
        addMenuAction?(options: { target: Target; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void; }): () => void;
        currentPlace?(): Place;
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

const titles = {
    user: "Données JSON de l’utilisateur",
    channel: "Données JSON du salon",
    guild: "Données JSON du serveur"
};

const accountMatch = "EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))"
    + " THEN json_extract(CAST(v AS TEXT), '$.id') END = ?1)";
const obfuscatedChannelFlag = 1 << 17;

const userSql = "WITH selected AS ("
    + " SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc FROM users WHERE k = ?2 AND " + accountMatch
    + ") SELECT json_extract(doc, '$.id') AS id,"
    + " CASE WHEN LENGTH(json_extract(doc, '$.username')) <= 80 THEN json_extract(doc, '$.username') END AS username,"
    + " CASE WHEN LENGTH(json_extract(doc, '$.global_name')) <= 128 THEN json_extract(doc, '$.global_name') END AS global_name,"
    + " CASE WHEN LENGTH(json_extract(doc, '$.discriminator')) <= 4 THEN json_extract(doc, '$.discriminator') END AS discriminator,"
    + " CASE WHEN LENGTH(json_extract(doc, '$.avatar')) <= 34 THEN json_extract(doc, '$.avatar') END AS avatar,"
    + " CASE WHEN json_type(doc, '$.public_flags') = 'integer' THEN json_extract(doc, '$.public_flags') END AS public_flags, json_type(doc, '$.bot') AS bot_type, json_type(doc, '$.system') AS system_type"
    + " FROM selected WHERE json_extract(doc, '$.id') = ?3 LIMIT 1";

const channelSql = "WITH selected AS ("
    + " SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc FROM channels WHERE k = ?2 AND " + accountMatch
    + ") SELECT json_extract(doc, '$.id') AS id, CASE WHEN json_type(doc, '$.type') = 'integer' THEN json_extract(doc, '$.type') END AS type,"
    + " CASE WHEN LENGTH(json_extract(doc, '$.name')) <= 128 THEN json_extract(doc, '$.name') END AS name,"
    + " CASE WHEN json_type(doc, '$.flags') = 'integer' THEN json_extract(doc, '$.flags') END AS flags, CASE WHEN json_type(doc, '$.position') = 'integer' THEN json_extract(doc, '$.position') END AS position, json_type(doc, '$.nsfw') AS nsfw_type,"
    + " CASE WHEN json_type(doc, '$.rate_limit_per_user') = 'integer' THEN json_extract(doc, '$.rate_limit_per_user') END AS rate_limit_per_user, CASE WHEN json_type(doc, '$.bitrate') = 'integer' THEN json_extract(doc, '$.bitrate') END AS bitrate,"
    + " CASE WHEN json_type(doc, '$.user_limit') = 'integer' THEN json_extract(doc, '$.user_limit') END AS user_limit FROM selected"
    + " WHERE json_extract(doc, '$.id') = ?3 AND json_type(doc, '$.type') = 'integer'"
    + " AND (json_type(doc, '$.flags') IS NULL OR (json_type(doc, '$.flags') = 'integer'"
    + " AND json_extract(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (json_extract(doc, '$.flags') & " + obfuscatedChannelFlag + ") = 0))"
    + " AND ((?4 = '' AND json_extract(doc, '$.type') IN (1, 3) AND COALESCE(json_type(doc, '$.guild_id'), 'null') = 'null')"
    + " OR (?4 <> '' AND json_extract(doc, '$.type') IN (0, 2, 4, 5, 10, 11, 12, 13, 15, 16)"
    + " AND (json_type(doc, '$.guild_id') IS NULL OR json_extract(doc, '$.guild_id') = ?4))) LIMIT 1";

const guildSql = "WITH selected AS ("
    + " SELECT k, CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc FROM guilds WHERE k = ?2 AND " + accountMatch
    + ") SELECT LTRIM(k, '0') AS id, CASE WHEN json_type(doc, '$.member_count') = 'integer' THEN json_extract(doc, '$.member_count') END AS member_count,"
    + " CASE WHEN LENGTH(json_extract(doc, '$.properties.name')) <= 128 THEN json_extract(doc, '$.properties.name') END AS name,"
    + " CASE WHEN LENGTH(json_extract(doc, '$.properties.icon')) <= 34 THEN json_extract(doc, '$.properties.icon') END AS icon,"
    + " json_extract(doc, '$.properties.owner_id') AS owner_id, CASE WHEN json_type(doc, '$.properties.verification_level') = 'integer' THEN json_extract(doc, '$.properties.verification_level') END AS verification_level,"
    + " CASE WHEN json_type(doc, '$.properties.explicit_content_filter') = 'integer' THEN json_extract(doc, '$.properties.explicit_content_filter') END AS explicit_content_filter"
    + " FROM selected WHERE json_type(doc, '$.properties') = 'object'"
    + " AND (json_type(doc, '$.id') IS NULL OR json_extract(doc, '$.id') = ?3)"
    + " AND (json_type(doc, '$.properties.id') IS NULL OR json_extract(doc, '$.properties.id') = ?3) LIMIT 1";

function boundedInt(value: unknown, maximum: number) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : undefined;
}

function translateBoolean(type: unknown) {
    return type === "true" || type === "false" ? type === "true" : undefined;
}

function name(value: unknown, limit: number) {
    if (typeof value !== "string" || !value.trim() || value.length > limit
        || /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(value)) return;
    if (/\b(?:mcc1-[A-Za-z0-9_-]{43}|(?:mc1|mct1|mct-link|mcl[12])\.[A-Za-z0-9_-]{22,})\b/u.test(value)) return;
    const secrets = inspectSecretText(value);
    return secrets !== "tooLong" && !secrets.length ? value : undefined;
}

function hash(value: unknown) {
    if (typeof value === "string" && /^(?:a_)?[0-9a-f]{32}(?![\s\S])/u.test(value)) return value;
}

function cacheProjection(row: Row, selected: Selection) {
    const { id } = selected;
    if (row.id !== id) return;
    if (selected.target === "user") {
        return {
            id, username: name(row.username, 80), global_name: name(row.global_name, 128),
            discriminator: typeof row.discriminator === "string" && /^(?:0|[0-9]{4})(?![\s\S])/u.test(row.discriminator) ? row.discriminator : undefined,
            bot: translateBoolean(row.bot_type), system: translateBoolean(row.system_type), avatar: hash(row.avatar), public_flags: boundedInt(row.public_flags, 0xffffffff)
        };
    }
    if (selected.target === "channel") {
        const type = boundedInt(row.type, 16);
        if (type === undefined) return;
        return {
            id, guild_id: selected.guild, type, name: name(row.name, 128), flags: boundedInt(row.flags, 0xffffffff),
            position: boundedInt(row.position, 1_000_000), nsfw: translateBoolean(row.nsfw_type), rate_limit_per_user: boundedInt(row.rate_limit_per_user, 21_600),
            bitrate: boundedInt(row.bitrate, 2_000_000), user_limit: boundedInt(row.user_limit, 100)
        };
    }
    return {
        id, name: name(row.name, 128), icon: hash(row.icon), owner_id: isSnowflake(row.owner_id) ? row.owner_id : undefined,
        member_count: boundedInt(row.member_count, 100_000_000), verification_level: boundedInt(row.verification_level, 4),
        explicit_content_filter: boundedInt(row.explicit_content_filter, 2)
    };
}

export function registerViewRawVariant(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores } = host;
    if (typeof ui.addMenuAction !== "function" || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.copy !== "function" || typeof stores?.sql !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const sql = stores.sql.bind(stores);
    const removers: (() => void)[] = [];
    let active = true;
    let operation: object | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        viewRawVariantEnabled: { type: "switch", title: "Inspecter les données locales des utilisateurs, salons et serveurs",
            default: defaults.enabled === true, onChange: clear }
    });

    function clear() {
        operation = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function getPlace() {
        try {
            const place = currentPlace();
            if (isSnowflake(place?.currentUserId) && (place.channelId === null || isSnowflake(place.channelId))
                && (place.guildId === null || isSnowflake(place.guildId))) return place;
        } catch { }
    }

    function selection(target: Target, context: MenuContext): Selection | undefined {
        if (!active || settings.viewRawVariantEnabled !== true || target !== context.target || !isSnowflake(context.id) || !isSnowflake(context.currentUserId)) return;
        const place = getPlace();
        if (!place || place.currentUserId !== context.currentUserId
            || (context.guildId !== undefined && context.guildId !== place.guildId)
            || (context.channelId !== undefined && context.channelId !== place.channelId)) return;
        const id = context.id;
        if ((target === "guild" && (place.guildId !== id || context.guildId !== id))
            || (target === "channel" && (place.channelId !== id || context.channelId !== id))
            || (target === "user" && context.userId !== id)) return;
        return { target, id, account: context.currentUserId, channel: place.channelId, guild: place.guildId };
    }

    function isCurrent(selected: Selection, ticket: object) {
        const place = getPlace();
        return active && settings.viewRawVariantEnabled === true && ticket === operation
            && place?.currentUserId === selected.account && place.channelId === selected.channel && place.guildId === selected.guild;
    }

    async function read(selected: Selection) {
        const { target, id, guild, account } = selected;
        const key = id.padStart(20, "0");
        const rows = target === "guild" ? await sql<Row>(guildSql, account, key, id)
            : target === "channel" ? await sql<Row>(channelSql, account, (guild ?? "").padStart(20, "0") + ":" + key, id, guild ?? "")
                : await sql<Row>(userSql, account, key, id);
        if (rows.length === 1 && rows[0]) {
            const result = cacheProjection(rows[0], selected);
            if (result) return JSON.stringify(result, null, 2);
        }
    }

    async function inspect(selected: Selection) {
        clear();
        const ticket = operation = {};
        try {
            const json = await read(selected);
            if (!isCurrent(selected, ticket)) return;
            if (!json) {
                ui.toast?.("Ces données sont indisponibles dans le cache du compte actif.");
                return;
            }
            const snapshot = json;
            const opened = open({ title: titles[selected.target], sections: [
                { type: "code", text: snapshot, highlight: true },
                { type: "buttons", buttons: [{ label: "Copier le JSON", onPress: () => { void copyCurrent(); } }] }
            ] });
            page = opened;

            async function copyCurrent() {
                if (page !== opened || !isCurrent(selected, ticket)) return;
                let fresh;
                try { fresh = await read(selected); } catch { }
                if (page !== opened || !isCurrent(selected, ticket)) return;
                if (fresh !== snapshot) {
                    clear();
                    ui.toast?.("Les données ont changé. Rouvre leur aperçu.");
                    return;
                }
                try { copy(snapshot); ui.toast?.("JSON copié."); } catch { }
            }
        } catch {
            if (isCurrent(selected, ticket)) ui.toast?.("Impossible d’afficher les données locales.");
        }
    }

    function stop() {
        active = false;
        clear();
        for (const remove of removers) {
            try { remove(); } catch { }
        }
        removers.length = 0;
    }

    host.onAccountSwitch(clear);
    host.onUnload(stop);
    try {
        for (const target of ["user", "channel", "guild"] as const) {
            removers.push(ui.addMenuAction({
                target, label: titles[target], visible: context => selection(target, context) !== undefined,
                onPress(context) {
                    const chosen = selection(target, context);
                    if (chosen) void inspect(chosen);
                }
            }));
        }
    } catch { stop(); return; }

    return { title: "ViewRawVariant", description: "Ouvre les champs disponibles du cache JSON de l’utilisateur sélectionné, du salon ou du serveur actif." };
}
