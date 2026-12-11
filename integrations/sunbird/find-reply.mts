/*
 * Midnightcord port of FindReply.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Settings = {
    readonly findReplyEnabled: boolean;
    readonly findReplyIncludePings: boolean;
    readonly findReplyIncludeAuthor: boolean;
    readonly findReplyHideButtonIfNoReply: boolean;
};
type Context = {
    messageId: string;
    channelId: string | null;
    currentUserId: string | null;
    message?: { id: string; channel_id: string; author?: { id: string; }; };
};
type Selection = { id: string; channel: string; account: string; author: string; };
type ReplyTarget = { id: string; guild: string; };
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
            visible(context: Context): boolean | Promise<boolean>;
            onPress(context: Context): void;
        }): () => void;
        openUrl?(url: string): void;
        openPage?(options: { title: string; sections: Buttons[]; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const limit = 100;
const pageSize = 10;
const accountMatches = `EXISTS (SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
    THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?3)`;
const lookupSql = `
WITH selected AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT))
        THEN CAST(json_extract(CAST(v AS TEXT), '$.author.id') AS TEXT) END AS author
    FROM messages WHERE k = ?1 AND ${accountMatches}
), candidates AS (
    SELECT k, CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM messages WHERE k >= ?2 AND k < SUBSTR(?1, 1, 20) || ';'
), replies AS (
    SELECT k, doc, CAST(json_extract(doc, '$.message_reference.message_id') AS TEXT) AS reply
    FROM candidates
)
SELECT LTRIM(SUBSTR(r.k, 22), '0') AS id,
    (SELECT SUBSTR(k, 1, 20) FROM channels WHERE k LIKE '%:' || SUBSTR(?1, 1, 20) LIMIT 1) AS guild
FROM replies r
WHERE EXISTS (SELECT 1 FROM selected WHERE author = ?4)
    AND (
        r.reply = LTRIM(SUBSTR(?1, 22), '0')
        OR (?5 = '1' AND INSTR(json_extract(r.doc, '$.content'), '<@' || ?4 || '>') > 0)
        OR (?6 = '1' AND LENGTH(r.reply) BETWEEN 17 AND 20 AND r.reply NOT GLOB '*[^0-9]*'
            AND EXISTS (
                SELECT 1 FROM messages referenced
                WHERE referenced.k = SUBSTR(?1, 1, 21) || SUBSTR('00000000000000000000' || r.reply, -20)
                    AND CASE WHEN json_valid(CAST(referenced.v AS TEXT))
                        THEN CAST(json_extract(CAST(referenced.v AS TEXT), '$.author.id') AS TEXT) END = ?4
            ))
    )
ORDER BY r.k LIMIT ${limit}`;
const presentSql = `SELECT 1 AS present FROM messages WHERE k IN (?1, ?2) AND ${accountMatches} LIMIT 2`;

function messageKey(channel: string, message: string) {
    return channel.padStart(20, "0") + ":" + message.padStart(20, "0");
}

function readSelection(context: Context): Selection | undefined {
    const { message, messageId: id, channelId: channel, currentUserId: account } = context;
    const author = message?.author?.id;
    if (!isSnowflake(id) || !isSnowflake(channel) || !isSnowflake(account) || !isSnowflake(author)
        || message?.id !== id || message.channel_id !== channel) return;
    return { id, channel, account, author };
}

export function registerFindReply(host: Host, defaults: {
    enabled?: boolean; includePings?: boolean; includeAuthor?: boolean; hideButtonIfNoReply?: boolean;
} = {}) {
    const { ui, stores } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.openUrl !== "function" || typeof ui.openPage !== "function"
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const openUrl = ui.openUrl.bind(ui);
    const openPage = ui.openPage.bind(ui);
    const sql = stores.sql.bind(stores);
    let active = true;
    let account: string | null | undefined;
    let generation = 0;
    let page: Page | undefined;
    const settings = host.settings.define({
        findReplyEnabled: { type: "switch", title: "Aller aux réponses depuis un message", default: defaults.enabled === true, onChange: invalidate },
        findReplyIncludePings: { type: "switch", title: "Inclure les mentions directes de l’auteur", default: defaults.includePings === true, onChange: invalidate },
        findReplyIncludeAuthor: { type: "switch", title: "Inclure les réponses à ses autres messages", default: defaults.includeAuthor === true, onChange: invalidate },
        findReplyHideButtonIfNoReply: { type: "switch", title: "Masquer l’action sans réponse en cache", default: defaults.hideButtonIfNoReply !== false, onChange: invalidate }
    });

    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.close(); } catch { }
    }

    function invalidate() {
        generation++;
        closePage();
    }

    function current(selection: Selection, revision = generation) {
        return active && settings.findReplyEnabled === true && revision === generation
            && (account === undefined || account === selection.account);
    }

    async function lookup(selection: Selection) {
        const nextTimestamp = ((BigInt(selection.id) >> 22n) + 1n) << 22n;
        if (nextTimestamp > 18446744073709551615n) return [];
        try {
            const rows = await sql<{ id?: unknown; guild?: unknown; }>(lookupSql,
                messageKey(selection.channel, selection.id), messageKey(selection.channel, String(nextTimestamp)), selection.account, selection.author,
                settings.findReplyIncludePings ? "1" : "0", settings.findReplyIncludeAuthor ? "1" : "0");
            const replies: ReplyTarget[] = [];
            for (const row of rows.slice(0, limit)) {
                if (!isSnowflake(row?.id) || typeof row.guild !== "string" || !/^\d{20}(?![\s\S])/.test(row.guild)) continue;
                const guild = row.guild.replace(/^0+/, "") || "@me";
                if (guild === "@me" || isSnowflake(guild)) replies.push({ id: row.id, guild });
            }
            return replies;
        } catch { return []; }
    }

    function navigate(selection: Selection, target: ReplyTarget) {
        try { openUrl(`discord://-/channels/${target.guild}/${selection.channel}/${target.id}`); } catch { }
    }

    async function jumpFromPage(selection: Selection, target: ReplyTarget, revision: number, panel: Page | undefined) {
        if (!panel || page !== panel || !current(selection, revision)) return;
        try {
            const present = await sql<{ present: number; }>(presentSql,
                messageKey(selection.channel, selection.id), messageKey(selection.channel, target.id), selection.account);
            if (present.length === 2 && page === panel && current(selection, revision)) navigate(selection, target);
        } catch { }
    }

    function present(selection: Selection, replies: ReplyTarget[], revision: number, offset = 0) {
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
        const selection = readSelection(context);
        if (!selection || !current(selection)) return;
        invalidate();
        const revision = generation;
        const replies = await lookup(selection);
        if (!current(selection, revision)) return;
        if (!replies.length) {
            ui.toast?.("Aucune réponse trouvée dans le cache de ce salon.");
            return;
        }
        navigate(selection, replies[0]);
        if (replies.length > 1) present(selection, replies, revision);
    }

    const remove = ui.addMessageAction({
        label: "Aller à la réponse",
        async visible(context) {
            const selection = readSelection(context);
            if (!selection || !current(selection)) return false;
            if (!settings.findReplyHideButtonIfNoReply) return true;
            const revision = generation;
            const replies = await lookup(selection);
            return current(selection, revision) && replies.length > 0;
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
