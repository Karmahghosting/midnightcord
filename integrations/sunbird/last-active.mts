/*
 * Midnightcord port of the LastActive context actions.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { decodeGuildAuthorMessage, guildAuthorMessagePath } from "./guild-message-search.mts";
import { logCacheDocument, logCacheKey, nonVisibleLogMessageFlags, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type QuickReplyScope, verifiedReplyChannel } from "./quick-reply-cache.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type MenuTarget = "channel" | "user";
type Context = Place & { target: string; id: string; userId?: string; };
type MenuAction = {
    target: MenuTarget;
    label: string;
    visible(context: Context): boolean;
    onPress(context: Context): void;
};
type Setting = { type: "switch"; title: string; default: boolean; onChange(): void; };
type ReadResponse = { readonly status: number; readonly ok: boolean; text(): string; };

interface Host {
    settings: { define(schema: { lastActiveEnabled: Setting; }): { readonly lastActiveEnabled: boolean; }; };
    stores?: MessageLogStores;
    discord?: { getForForeground?(account: string, path: string): Promise<ReadResponse>; };
    ui?: {
        currentPlace?(): Place;
        addMenuAction?(options: MenuAction): () => void;
        openUrl?(address: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const recentMessageLimit = 128;
// Args ?1 to ?4 prove the account and channel. The cache fallback also requires ?5 (key prefix) and ?6 (author).
const visibleChannelSql = verifiedReplyChannel + `, visible AS (
    SELECT 1 FROM scope CROSS JOIN channel
    WHERE COALESCE(JSON_TYPE(channel.doc, '$.nsfw'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(channel.doc, '$.is_message_request'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(channel.doc, '$.is_spam'), 'false') = 'false'
        AND JSON_EXTRACT(channel.doc, '$.type') IN (0, 1, 3, 5, 10, 11)
)`;
const verifyChannelSql = visibleChannelSql + "\nSELECT 1 AS verified FROM visible LIMIT 1";
const searchSql = visibleChannelSql + `, recent AS MATERIALIZED (
    SELECT k, ${logCacheDocument} AS doc
    FROM messages
    WHERE k >= ?5 || ':' AND k < ?5 || ';'
        AND EXISTS (SELECT 1 FROM visible)
    ORDER BY k DESC LIMIT ${recentMessageLimit}
), candidates AS (
    SELECT k, doc, CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) AS id FROM recent
)
SELECT id FROM candidates
WHERE LENGTH(CAST(id AS BLOB)) BETWEEN 17 AND 20 AND INSTR(CAST(id AS BLOB), X'00') = 0
    AND SUBSTR(id, 1, 1) <> '0' AND id NOT GLOB '*[^0-9]*'
    AND (LENGTH(id) < 20 OR id <= '18446744073709551615')
    AND k = ?5 || ':' || SUBSTR('00000000000000000000' || id, -20)
    AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
    AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?4)
    AND CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) = ?6
    AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
    AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'false') = 'false'
    AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.ephemeral'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
ORDER BY k DESC LIMIT 1`;

export function registerLastActive(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, stores, discord } = host;
    if (typeof ui?.currentPlace !== "function" || typeof ui.addMenuAction !== "function" || typeof ui.openUrl !== "function"
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openUrl.bind(ui);
    const addMenuAction = ui.addMenuAction.bind(ui);
    const showToast = ui.toast?.bind(ui);
    const sql = stores.sql.bind(stores);
    const get = typeof discord?.getForForeground === "function" ? discord.getForForeground.bind(discord) : undefined;
    let active = true;
    let account: string | null | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        lastActiveEnabled: { type: "switch", title: "Retrouver le dernier message d’un auteur", default: defaults.enabled === true, onChange: invalidate }
    });

    function invalidate() { pending = undefined; }

    function foreground(): QuickReplyScope | undefined {
        if (!active || settings.lastActiveEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = currentPlace();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && (guildId == null || isSnowflake(guildId))
                && (account === undefined || account === currentUserId)) return { accountId: currentUserId, channelId, guildId: guildId ?? null };
        } catch { }
    }

    function selection(target: MenuTarget, context: Context) {
        const scope = foreground();
        if (!scope || context.target !== target || (context.currentUserId != null && context.currentUserId !== scope.accountId)
            || (context.channelId != null && context.channelId !== scope.channelId)
            || (context.guildId != null && context.guildId !== scope.guildId)) return;
        if (target === "channel") {
            if (context.id === scope.channelId) return { scope, author: scope.accountId };
        } else if (isSnowflake(context.id) && (context.userId === undefined || context.userId === context.id)) {
            return { scope, author: context.id };
        }
    }

    function toast(text: string) { try { showToast?.(text); } catch { } }

    async function jump(target: MenuTarget, context: Context) {
        if (pending) return;
        const selected = selection(target, context);
        if (!selected) return;

        const { scope, author } = selected;
        const { accountId, channelId, guildId } = scope;
        const args = [accountId, logCacheKey(guildId ?? "0", channelId), channelId, guildId ?? ""];
        const ticket = pending = {};
        const current = () => {
            const here = foreground();
            return pending === ticket && here?.accountId === accountId && here.channelId === channelId && here.guildId === guildId;
        };
        try {
            let id: string;
            if (guildId && get) {
                const verified = await sql<{ verified?: unknown; }>(verifyChannelSql, ...args);
                if (!current()) return;
                if (verified.length !== 1 || verified[0]?.verified !== 1) return toast("Impossible de vérifier le salon actif.");
                const guildScope = { guild: guildId, channel: channelId };
                const response = await get(accountId, guildAuthorMessagePath(guildScope, author, "desc"));
                if (!current()) return;
                const result = decodeGuildAuthorMessage(response, guildScope, author);
                if (result.kind === "indexing") return toast("Discord indexe encore les messages de ce salon.");
                if (result.kind === "empty") return toast("Aucun message de cet auteur trouvé dans ce salon.");
                if (result.kind !== "found") return toast("Discord n’a pas pu vérifier le dernier message.");
                id = result.id;
            } else {
                const rows = await sql<{ id?: unknown; }>(searchSql, ...args, channelId.padStart(20, "0"), author);
                if (!current()) return;
                if (rows.length === 0) return toast("Aucun message de cet auteur dans les derniers messages en cache.");
                const cached = rows.length === 1 && rows[0]?.id;
                if (!isSnowflake(cached)) return toast("Le message en cache n’a pas pu être vérifié.");
                id = cached;
            }
            open(`discord://-/channels/${guildId ?? "@me"}/${channelId}/${id}`);
        } catch {
            if (current()) toast("Impossible d’ouvrir le dernier message.");
        } finally {
            if (pending === ticket) pending = undefined;
        }
    }

    function add(target: MenuTarget, label: string) {
        return addMenuAction({
            target, label,
            visible: context => selection(target, context) !== undefined,
            onPress(context) { void jump(target, context); }
        });
    }

    const removeUser = add("user", "Aller à son dernier message");
    const removeChannel = add("channel", "Aller à mon dernier message");
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        removeUser();
        removeChannel();
    });
    return { title: "LastActive", description: "Retrouve le dernier message d’un auteur dans le salon ouvert, par la recherche Discord ou dans le cache." };
}
