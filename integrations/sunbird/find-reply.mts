/*
 * Midnightcord port of FindReply.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Settings = {
    readonly findReplyEnabled: boolean;
    readonly findReplyIncludePings: boolean;
    readonly findReplyIncludeAuthor: boolean;
    readonly findReplyHideButtonIfNoReply: boolean;
};
type Place = { account: string; channel: string; guild: string; };
type Context = {
    messageId: string;
    channelId: string | null;
    currentUserId: string | null;
    message?: { id: string; channel_id: string; author?: { id: string; }; };
};
type Selection = Place & { id: string; author: string; };
type Button = { label: string; onPress(): void; };
type Buttons = { type: "buttons"; buttons: Button[]; };
type Page = { close(): void; };

interface Host {
    settings: { define(schema: Record<keyof Settings, {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }>): Settings; };
    stores?: { sql<Row>(query: string, ...args: string[]): Promise<Row[]>; };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: Context): boolean;
            onPress(context: Context): void;
        }): () => void;
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        openUrl?(url: string): void;
        openPage?(options: { title: string; sections: Buttons[]; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const limit = 100;
const candidateLimit = 1500;
const pageSize = 10;
const rememberedVisibilityMs = 1800;
const channelSql = `
WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), channel AS (
    SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2
), scope AS (
    SELECT 1 FROM owner CROSS JOIN channel
    WHERE JSON_EXTRACT(owner.doc, '$.id') = ?1
      AND JSON_EXTRACT(channel.doc, '$.id') = ?3
      AND JSON_TYPE(channel.doc, '$.type') = 'integer'
      AND ((?4 = '' AND JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL AND JSON_EXTRACT(channel.doc, '$.type') IN (1, 3))
       OR (?4 <> '' AND COALESCE(JSON_EXTRACT(channel.doc, '$.guild_id'), ?4) = ?4
            AND JSON_EXTRACT(channel.doc, '$.type') IN (0, 2, 5, 10, 11, 12, 13, 15, 16)))
      AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')
      AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
      AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
          AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & 131072) = 0))
)`;

function visibleMessage(doc: string, key: string) {
    return `
    JSON_EXTRACT(${doc}, '$.id') = LTRIM(SUBSTR(${key}, 22), '0')
    AND JSON_EXTRACT(${doc}, '$.channel_id') = ?3
    AND COALESCE(JSON_EXTRACT(${doc}, '$.guild_id'), ?4) = ?4
    AND COALESCE(JSON_TYPE(${doc}, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(${doc}, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(${doc}, '$.redacted'), 'null') IN ('null', 'false')
    AND (JSON_TYPE(${doc}, '$.flags') IS NULL OR (JSON_TYPE(${doc}, '$.flags') = 'integer'
         AND JSON_EXTRACT(${doc}, '$.flags') BETWEEN 0 AND 4294967295
         AND (JSON_EXTRACT(${doc}, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))`;
}

const lookupSql = channelSql + `
, source AS (
    SELECT k, ${logCacheDocument} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), candidates AS (
    SELECT k, ${logCacheDocument} AS doc
    FROM messages WHERE k >= ?6 AND k < SUBSTR(?5, 1, 20) || ';'
        AND EXISTS (SELECT 1 FROM source WHERE ${visibleMessage("source.doc", "source.k")}
            AND JSON_EXTRACT(source.doc, '$.author.id') = ?7)
    ORDER BY k LIMIT ${candidateLimit}
), replies AS (
    SELECT k, doc, CASE WHEN COALESCE(JSON_EXTRACT(doc, '$.message_reference.type'), 0) = 0
         AND COALESCE(JSON_EXTRACT(doc, '$.message_reference.channel_id'), ?3) = ?3
         AND COALESCE(JSON_EXTRACT(doc, '$.message_reference.guild_id'), ?4) = ?4
         AND JSON_TYPE(doc, '$.message_reference.message_id') = 'text'
         THEN JSON_EXTRACT(doc, '$.message_reference.message_id') END AS reply
    FROM candidates
)
SELECT LTRIM(SUBSTR(r.k, 22), '0') AS id FROM replies r
WHERE ${visibleMessage("r.doc", "r.k")} AND (
    r.reply = LTRIM(SUBSTR(?5, 22), '0')
    OR (?8 = '1' AND JSON_TYPE(r.doc, '$.content') = 'text'
        AND INSTR(JSON_EXTRACT(r.doc, '$.content'), '<@' || ?7 || '>') > 0)
    OR (?9 = '1' AND LENGTH(r.reply) BETWEEN 17 AND 20 AND r.reply NOT GLOB '*[^0-9]*'
        AND EXISTS (
            SELECT 1 FROM (SELECT k, ${logCacheDocument} AS doc FROM messages
                WHERE k = SUBSTR(?5, 1, 21) || SUBSTR('00000000000000000000' || r.reply, -20)) AS parent
            WHERE ${visibleMessage("parent.doc", "parent.k")} AND JSON_EXTRACT(parent.doc, '$.author.id') = ?7
        ))
) ORDER BY r.k LIMIT ${limit}`;

const presentSql = channelSql + `
, records AS (SELECT k, ${logCacheDocument} AS doc FROM messages WHERE k IN (?5, ?6) AND EXISTS (SELECT 1 FROM scope))
SELECT 1 AS present FROM records WHERE ${visibleMessage("records.doc", "records.k")}
    AND (k = ?6 OR JSON_EXTRACT(records.doc, '$.author.id') = ?7) LIMIT 2`;

function scopeArgs({ account, channel, guild }: Place) {
    return [account, logCacheKey(guild, channel), channel, guild];
}

function samePlace(before: Place, after: Place | undefined) {
    return before.account === after?.account && before.channel === after.channel && before.guild === after.guild;
}

export function registerFindReply(host: Host, defaults: {
    enabled?: boolean; includePings?: boolean; includeAuthor?: boolean; hideButtonIfNoReply?: boolean;
} = {}) {
    const { ui, stores } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.currentPlace !== "function" || typeof ui.openUrl !== "function"
        || typeof ui.openPage !== "function" || typeof stores?.sql !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const openUrl = ui.openUrl.bind(ui);
    const openPage = ui.openPage.bind(ui);
    const sql = stores.sql.bind(stores);
    let active = true;
    let account: string | null | undefined;
    let generation = 0;
    let page: Page | undefined;
    let visibility: { selection: Selection; expires: number; found?: boolean; } | undefined;
    const settings = host.settings.define({
        findReplyEnabled: { type: "switch", title: "Aller aux réponses depuis un message", default: defaults.enabled === true, onChange: invalidate },
        findReplyIncludePings: { type: "switch", title: "Inclure les mentions directes de l’auteur", default: defaults.includePings === true, onChange: invalidate },
        findReplyIncludeAuthor: { type: "switch", title: "Inclure les réponses à ses autres messages", default: defaults.includeAuthor === true, onChange: invalidate },
        findReplyHideButtonIfNoReply: { type: "switch", title: "Masquer l’action après une recherche sans réponse", default: defaults.hideButtonIfNoReply !== false, onChange: invalidate }
    });

    function foreground(): Place | undefined {
        if (!active || settings.findReplyEnabled !== true) return;
        try {
            const place = where();
            if (isSnowflake(place?.currentUserId) && isSnowflake(place.channelId)
                && (account === undefined || account === place.currentUserId) && (place.guildId == null || isSnowflake(place.guildId))) {
                return { account: place.currentUserId, channel: place.channelId, guild: place.guildId ?? "" };
            }
        } catch { }
    }

    function selected(context: Context): Selection | undefined {
        const scope = foreground();
        const { message, messageId: id } = context;
        const author = message?.author?.id;
        if (!scope || scope.account !== context.currentUserId || scope.channel !== context.channelId
            || !isSnowflake(id) || !isSnowflake(author) || message?.id !== id || message.channel_id !== scope.channel) return;
        return { ...scope, id, author };
    }

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.close(); } catch { }
    }

    function invalidate() {
        generation++;
        visibility = undefined;
        closePage();
    }

    function current(selection: Selection, revision = generation) {
        return revision === generation && samePlace(selection, foreground());
    }

    async function lookup(selection: Selection) {
        const nextTimestamp = ((BigInt(selection.id) >> 22n) + 1n) << 22n;
        if (nextTimestamp > 18446744073709551615n) return [];
        try {
            const rows = await sql<{ id?: unknown; }>(lookupSql, ...scopeArgs(selection),
                logCacheKey(selection.channel, selection.id), logCacheKey(selection.channel, String(nextTimestamp)), selection.author,
                settings.findReplyIncludePings ? "1" : "0", settings.findReplyIncludeAuthor ? "1" : "0");
            return rows.slice(0, limit).map(row => row?.id).filter(isSnowflake);
        } catch { }
    }

    function navigate(selection: Selection, target: string) {
        try { openUrl(`discord://-/channels/${selection.guild || "@me"}/${selection.channel}/${target}`); } catch { }
    }

    async function jumpFromPage(selection: Selection, target: string, revision: number, panel: Page | undefined) {
        if (!panel || page !== panel || !current(selection, revision)) return;
        try {
            const present = await sql<{ present: number; }>(presentSql, ...scopeArgs(selection),
                logCacheKey(selection.channel, selection.id), logCacheKey(selection.channel, target), selection.author);
            if (present.length === 2 && page === panel && current(selection, revision)) navigate(selection, target);
        } catch { }
    }

    function present(selection: Selection, replies: string[], revision: number, offset = 0) {
        if (!current(selection, revision)) return;
        closePage();
        let panel: Page | undefined;
        const sections: Buttons[] = replies.slice(offset, offset + pageSize).map((target, index) => ({ type: "buttons", buttons: [{
            label: "Réponse " + (offset + index + 1),
            onPress: () => { void jumpFromPage(selection, target, revision, panel); }
        }] }));
        const navigation: Button[] = [];
        if (offset > 0) navigation.push({
            label: "Précédentes", onPress() { if (panel && page === panel) present(selection, replies, revision, offset - pageSize); }
        });
        if (offset + pageSize < replies.length) navigation.push({
            label: "Suivantes", onPress() { if (panel && page === panel) present(selection, replies, revision, offset + pageSize); }
        });
        if (navigation.length) sections.push({ type: "buttons", buttons: navigation });
        try { panel = page = openPage({ title: "Réponses en cache", sections }); } catch { }
    }

    async function open(context: Context) {
        const selection = selected(context);
        if (!selection) return;
        invalidate();
        const revision = generation;
        const replies = await lookup(selection);
        if (!current(selection, revision)) return;
        if (replies) visibility = { selection, expires: Date.now() + rememberedVisibilityMs, found: replies.length > 0 };
        if (!replies?.length) {
            ui.toast?.(replies ? "Aucune réponse trouvée dans le cache de ce salon." : "Impossible de lire les réponses dans le cache.");
            return;
        }
        navigate(selection, replies[0]);
        if (replies.length > 1) present(selection, replies, revision);
    }

    const remove = ui.addMessageAction({
        label: "Aller à la réponse",
        visible(context) {
            const selection = selected(context);
            if (!selection) return false;
            if (!settings.findReplyHideButtonIfNoReply) return true;
            const cached = visibility;
            if (cached && samePlace(selection, cached.selection) && cached.selection.id === selection.id
                && cached.selection.author === selection.author && cached.expires > Date.now()) return cached.found !== false;
            const probe: NonNullable<typeof visibility> = { selection, expires: Date.now() + rememberedVisibilityMs };
            visibility = probe;
            const revision = generation;
            // Desktop renders menu visibility synchronously. An unchecked message remains available while its cache is read.
            void lookup(selection).then(replies => {
                if (visibility === probe && current(selection, revision) && replies) probe.found = replies.length > 0;
            });
            return true;
        },
        onPress(context) { void open(context); }
    });
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => { active = false; invalidate(); remove(); });
    return { title: "FindReply", description: "Retrouve les réponses dans le cache du salon ouvert." };
}
