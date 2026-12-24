/*
 * Midnightcord port of RoleColorEverywhere's message tint by KingFish, lewisakura, AutumnVN, Kyuuhachi and jamesbt365.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, logScopeArgs, type MessageLogScope, type MessageLogStores, nonVisibleLogMessageFlags, sameLogScope } from "./message-log-cache-scope.mts";
import { isSnowflake, roleMessageColorIntensities } from "./portable-settings.mjs";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";

type Context = {
    messageId: string;
    channelId?: string | null;
    currentUserId?: string | null;
    message?: { id?: unknown; channel_id?: unknown; guild_id?: unknown; author?: { id?: unknown; }; state?: unknown; };
};
type Tint = { textColor: number; };
type Remover = (() => void) & { update?(userId?: string): void; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Select = { type: "select"; title: string; options: { value: string; label: string; }[]; default: string; onChange(): void; };

interface Host {
    settings: { define(schema: { roleColorEverywhereEnabled: Switch; roleColorEverywhereIntensity: Select; roleColorEverywhereMembers?: Switch; }): {
        readonly roleColorEverywhereEnabled: boolean;
        readonly roleColorEverywhereIntensity: string;
        readonly roleColorEverywhereMembers?: boolean;
    }; };
    sleep?(ms: number): Promise<void>;
    stores?: MessageLogStores;
    ui: {
        currentPlace?(): { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
        addMemberDecoration?(options: { render(ctx: { userId: string }): { text: string; color: number } | null; }): Remover;
        addMessageAccessory?(options: {
            placement: "content";
            render(context: Context): Promise<Tint | undefined> | undefined;
        }): Remover;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Texte des messages aux couleurs des rôles";
const defaultIntensity = "30";
const intensities = roleMessageColorIntensities.map(value => ({ value: String(value), label: `${value} %` }));
const maxRoles = 512;
const maxPendingReads = 128;
const guildDocument = `CASE WHEN LENGTH(CAST(v AS BLOB)) <= 1048576 AND JSON_VALID(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END`;

const messageAuthor = verifiedReplyChannel + `,
message_doc AS MATERIALIZED (
    SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), author AS (
    SELECT JSON_EXTRACT(doc, '$.author.id') AS id FROM message_doc
    WHERE JSON_EXTRACT(doc, '$.id') = ?6 AND JSON_EXTRACT(doc, '$.channel_id') = ?3
        AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.ephemeral'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
        AND COALESCE(JSON_EXTRACT(doc, '$.state'), '') <> 'SEND_FAILED'
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
        AND JSON_TYPE(doc, '$.author.id') = 'text' AND LENGTH(CAST(id AS BLOB)) BETWEEN 17 AND 20
        AND id NOT GLOB '*[^0-9]*' AND INSTR(CAST(id AS BLOB), X'00') = 0 AND SUBSTR(id, 1, 1) <> '0'
        AND (LENGTH(id) < 20 OR id <= '18446744073709551615') AND (?7 = '' OR id = ?7)
)`;
const assignedColor = `, member_doc AS MATERIALIZED (
    SELECT ${logCacheDocument} AS doc, author.id AS id FROM author
    JOIN members ON members.k = SUBSTR('00000000000000000000' || ?4, -20) || ':' || SUBSTR('00000000000000000000' || author.id, -20)
), assignment AS (
    SELECT JSON_EXTRACT(doc, '$.roles') AS roles FROM member_doc
    WHERE CAST(COALESCE(JSON_EXTRACT(doc, '$.user_id'), JSON_EXTRACT(doc, '$.user.id')) AS TEXT) = id
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR CAST(JSON_EXTRACT(doc, '$.user.id') AS TEXT) = id)
        AND COALESCE(CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND JSON_TYPE(doc, '$.roles') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.roles') BETWEEN 1 AND ${maxRoles}
), guild_doc AS MATERIALIZED (
    SELECT ${guildDocument} AS doc FROM guilds WHERE k = SUBSTR('00000000000000000000' || ?4, -20)
        AND EXISTS (SELECT 1 FROM assignment)
), guild_roles AS (
    SELECT CASE WHEN JSON_TYPE(doc, '$.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.roles')
        WHEN JSON_TYPE(doc, '$.properties.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.properties.roles') END AS roles
    FROM guild_doc
    WHERE CAST(COALESCE(JSON_EXTRACT(doc, '$.properties.id'), JSON_EXTRACT(doc, '$.id')) AS TEXT) = ?4
        AND COALESCE(CAST(JSON_EXTRACT(doc, '$.properties.id') AS TEXT), ?4) = ?4
        AND COALESCE(CAST(JSON_EXTRACT(doc, '$.id') AS TEXT), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
), role_entries AS MATERIALIZED (
    SELECT CASE WHEN item.type = 'object' THEN item.value END AS doc FROM guild_roles CROSS JOIN JSON_EACH(guild_roles.roles) AS item
    LIMIT ${maxRoles + 1}
), assigned_ids AS (
    SELECT CAST(items.value AS TEXT) AS id FROM assignment CROSS JOIN JSON_EACH(assignment.roles) AS items
    WHERE items.type IN ('text', 'integer') AND CAST(items.value AS TEXT) <> ?4
    GROUP BY id HAVING COUNT(*) = 1
), selected AS (
    SELECT assigned_ids.id, JSON_EXTRACT(doc, '$.position') AS pos,
        CASE WHEN JSON_TYPE(doc, '$.colors') = 'object' THEN CASE WHEN JSON_TYPE(doc, '$.colors.primary_color') = 'integer'
            THEN JSON_EXTRACT(doc, '$.colors.primary_color') END
            WHEN COALESCE(JSON_TYPE(doc, '$.colors'), 'null') = 'null' AND JSON_TYPE(doc, '$.color') = 'integer'
            THEN JSON_EXTRACT(doc, '$.color') END AS color
    FROM role_entries JOIN assigned_ids ON assigned_ids.id = CAST(JSON_EXTRACT(doc, '$.id') AS TEXT)
    WHERE JSON_TYPE(doc, '$.id') IN ('text', 'integer') AND JSON_TYPE(doc, '$.position') = 'integer'
        AND pos BETWEEN 0 AND 1000000 AND (SELECT COUNT(*) FROM role_entries) <= ${maxRoles}
        AND LENGTH(CAST(assigned_ids.id AS BLOB)) BETWEEN 17 AND 20 AND assigned_ids.id NOT GLOB '*[^0-9]*'
        AND INSTR(CAST(assigned_ids.id AS BLOB), X'00') = 0 AND SUBSTR(assigned_ids.id, 1, 1) <> '0'
        AND (LENGTH(assigned_ids.id) < 20 OR assigned_ids.id <= '18446744073709551615')
)
SELECT color FROM selected WHERE color BETWEEN 1 AND 16777215
    AND (SELECT COUNT(*) FROM selected AS copies WHERE copies.id = selected.id) = 1
ORDER BY pos DESC, LENGTH(id), id LIMIT 1;`;
const foregroundRoleColorSql = messageAuthor + assignedColor;
const memberRoleColorSql = verifiedReplyChannel + `, author AS (SELECT ?5 AS id FROM scope)` + assignedColor;

function intensity(raw: number | string | undefined) {
    return intensities.some(option => option.value === String(raw)) ? String(raw) : defaultIntensity;
}

export function registerRoleColorEverywhere(host: Host, defaults: { enabled?: boolean; colorChatMessages?: boolean; messageSaturation?: number; } = {}) {
    const { ui, stores } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAccessory !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const place = ui.currentPlace.bind(ui);
    const attach = ui.addMessageAccessory.bind(ui);
    const sql = stores.sql.bind(stores);
    let active = true;
    let expectedAccount: string | null | undefined;
    let generation = 0;
    let accessory: Remover | undefined;
    let members: Remover | undefined;
    const showMembers = typeof ui.addMemberDecoration === "function" && typeof host.sleep === "function";
    let listScope: MessageLogScope | undefined;
    const colors = new Map<string, number>();
    const queue = new Set<string>();
    let reading = false;
    const pending = new Map<string, Promise<Tint | undefined>>();

    const settings = host.settings.define({
        roleColorEverywhereEnabled: { type: "switch", title, default: defaults.enabled === true && defaults.colorChatMessages === true, onChange: refresh },
        ...(showMembers && { roleColorEverywhereMembers: {
            type: "switch", title: "Afficher la couleur du rôle dans la liste des membres", default: false, onChange: refresh
        } }),
        roleColorEverywhereIntensity: {
            type: "select", title: "Intensité de la couleur du rôle", options: intensities,
            default: intensity(defaults.messageSaturation), onChange: refresh
        }
    });

    function foreground(context: Partial<Context> = {}): MessageLogScope | undefined {
        try {
            const { channelId, guildId, currentUserId } = place();
            if (!isSnowflake(currentUserId) || !isSnowflake(guildId) || !isSnowflake(channelId)
                || (expectedAccount !== undefined && expectedAccount !== currentUserId)
                || (context.currentUserId != null && context.currentUserId !== currentUserId)
                || (context.channelId != null && context.channelId !== channelId)) return;
            return { accountId: currentUserId, channelId, guildId };
        } catch { }
    }

    function render(context: Context) {
        const opacity = Number(intensity(settings.roleColorEverywhereIntensity));
        if (!active || settings.roleColorEverywhereEnabled !== true || opacity === 0 || !isSnowflake(context.messageId)) return;
        const scope = foreground(context);
        if (!scope) return;
        const { message, messageId } = context;
        if (message && (message.state === "SEND_FAILED" || message.id !== messageId || (message.channel_id != null && message.channel_id !== scope.channelId)
            || (message.guild_id != null && message.guild_id !== scope.guildId) || (message.author?.id != null && !isSnowflake(message.author.id)))) return;
        const args = logScopeArgs(scope);
        if (!args) return;
        const authorId = typeof message?.author?.id === "string" ? message.author.id : "";
        const expected = generation;
        const key = [expected, scope.accountId, scope.guildId, scope.channelId, messageId, authorId].join(":");
        const inFlight = pending.get(key);
        if (inFlight) return inFlight;
        if (pending.size >= maxPendingReads) return;
        const read = (async () => {
            try {
                const rows = await sql<{ color: unknown; }>(foregroundRoleColorSql, ...args, logCacheKey(scope.channelId, messageId), messageId, authorId);
                if (generation !== expected || !sameLogScope(scope, foreground(context)) || rows.length !== 1) return;
                const { color } = rows[0];
                if (typeof color !== "number" || !Number.isInteger(color) || color < 1 || color > 0xffffff) return;
                return { textColor: Math.round(opacity * 255 / 100) * 0x1000000 + color };
            } catch { }
        })();
        pending.set(key, read);
        // The native renderer may synchronously check the same message as its promise resolves.
        void read.then(() => Promise.resolve().then(() => pending.delete(key)));
        return read;
    }

    function resetList() {
        colors.clear();
        queue.clear();
        listScope = foreground();
    }

    // Member rows render synchronously. Read only requested members, one indexed lookup at a time.
    async function readMembers() {
        if (reading) return;
        reading = true;
        try {
            while (queue.size && listScope && members) {
                const scope = listScope;
                const args = logScopeArgs(scope);
                const id = queue.values().next().value;
                if (!args || !id || !sameLogScope(scope, foreground())) return;
                queue.delete(id);
                try {
                    const rows = await sql<{ color: number }>(memberRoleColorSql, ...args, id);
                    if (listScope !== scope || !sameLogScope(scope, foreground()) || rows.length !== 1) continue;
                    const color = rows[0]?.color;
                    if (!Number.isInteger(color) || color < 1 || color > 0xffffff) continue;
                    colors.set(id, color);
                    members?.update?.(id);
                } catch { }
            }
        } finally { reading = false; }
    }

    function renderMember({ userId }: { userId: string }) {
        if (!active || !settings.roleColorEverywhereMembers || !settings.roleColorEverywhereEnabled
            || !isSnowflake(userId) || !listScope || !sameLogScope(listScope, foreground())) return null;
        const color = colors.get(userId);
        if (color === undefined && colors.size < 512 && queue.size < maxPendingReads) {
            colors.set(userId, 0);
            queue.add(userId);
            void Promise.resolve().then(readMembers);
        }
        return color ? { text: "●", color: 0xff000000 + color } : null;
    }

    async function watchList(version: number) {
        let last = Date.now();
        while (generation === version && members && host.sleep) {
            try { await host.sleep(1000); } catch { return; }
            if (generation !== version || !members) return;
            const current = foreground();
            if (Date.now() - last < 60_000 && (listScope ? sameLogScope(listScope, current) : !current)) continue;
            last = Date.now();
            resetList();
            members.update?.();
        }
    }

    function refresh() {
        generation++;
        members?.();
        members = undefined;
        resetList();
        if (active && settings.roleColorEverywhereEnabled && settings.roleColorEverywhereMembers && showMembers) {
            members = ui.addMemberDecoration?.({ render: renderMember });
            void watchList(generation);
        }
        if (!active || settings.roleColorEverywhereEnabled !== true) {
            accessory?.();
            accessory = undefined;
        } else if (accessory) accessory.update?.();
        else accessory = attach({ placement: "content", render });
    }

    host.onAccountSwitch(accountId => {
        expectedAccount = isSnowflake(accountId) ? accountId : null;
        refresh();
    });
    host.onUnload(() => { active = false; refresh(); });

    return { title, description: "Nuance le texte d’un message avec la couleur du rôle le plus élevé de son auteur.", refresh };
}
