/*
 * Midnightcord conversation preview through Sunbird's visible channel menu.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { type PrivatePreviewRow as Row, readPrivateConversationPreview } from "./preview-private-conversation-cache.mts";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Place = { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
type MenuContext = { target: string; id: string; userId?: string; channelId?: string; guildId?: string; currentUserId: string | null; };
type Selection = { channel: string; foreground: string; guild: string; account: string; };
type PrivateSelection = { peer: string; foreground: string | null; account: string; };
type Section = { type: "text"; title: string; text: string; };
type RevocablePage = { revoke(): void; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: { define(schema: { previewMessageEnabled: Switch; previewMessageIncludeDms: Switch; }): {
        readonly previewMessageEnabled: boolean;
        readonly previewMessageIncludeDms: boolean;
    }; };
    ui: {
        addMenuAction?(options: {
            target: "channel" | "user"; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void;
        }): (() => void) | undefined;
        currentPlace?(): Place;
        openRevocablePage?(options: { title: string; sections: Section[]; }): RevocablePage;
        toast?(text: string): void;
    };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const limit = 5;
const sourceLimit = 12;
const maxContentLength = 400;
const maxSourceLength = 800;
const pageLifetimeMs = 20_000;

const recentTextSql = `
WITH account AS (
    SELECT 1 FROM meta WHERE k = 'me' AND CASE WHEN json_valid(CAST(v AS TEXT))
        THEN CAST(json_extract(CAST(v AS TEXT), '$.id') AS TEXT) END = ?1
), channel AS (
    SELECT CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM channels WHERE k = ?2
), recent AS (
    SELECT k, CASE WHEN json_valid(CAST(v AS TEXT)) THEN CAST(v AS TEXT) END AS doc
    FROM messages
    WHERE k >= ?3 || ':' AND k < ?3 || ';'
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*'
        AND EXISTS (SELECT 1 FROM account)
        AND EXISTS (SELECT 1 FROM channel
            WHERE CAST(json_extract(doc, '$.id') AS TEXT) = ?4
                AND (json_type(doc, '$.guild_id') IS NULL OR CAST(json_extract(doc, '$.guild_id') AS TEXT) = ?5)
                AND json_extract(doc, '$.type') IN (0, 5, 10, 11))
    ORDER BY k DESC LIMIT ${sourceLimit}
)
SELECT LTRIM(SUBSTR(k, 22), '0') AS id,
    CAST(json_extract(doc, '$.channel_id') AS TEXT) AS channel,
    SUBSTR(COALESCE(json_extract(doc, '$.author.global_name'), json_extract(doc, '$.author.username')), 1, 80) AS author,
    SUBSTR(json_extract(doc, '$.content'), 1, ${maxSourceLength}) AS content
FROM recent
WHERE CAST(json_extract(doc, '$.id') AS TEXT) = LTRIM(SUBSTR(k, 22), '0')
    AND CAST(json_extract(doc, '$.channel_id') AS TEXT) = ?4
    AND (json_type(doc, '$.guild_id') IS NULL OR CAST(json_extract(doc, '$.guild_id') AS TEXT) = ?5)
    AND json_extract(doc, '$.type') IN (0, 19)
    AND json_type(doc, '$.content') = 'text'
ORDER BY k DESC LIMIT ${limit}`;

function stripControls(text: string) {
    return text.replace(/[\p{Bidi_Control}\p{Cc}\uD800-\uDFFF]/gu,
        character => character === "\n" || character === "\t" ? character : " ");
}

function previewText(text: string) {
    // Hide raw spoiler contents even if the cached text ends in an unclosed spoiler.
    const visible = stripControls(text.slice(0, maxSourceLength))
        .split("||").map((part, index) => index % 2 ? "[spoiler masqué]" : part).join("").trim();
    if (visible.length <= maxContentLength) return visible;
    const lastCodeUnit = visible.charCodeAt(maxContentLength - 1);
    const cut = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? maxContentLength - 1 : maxContentLength;
    return visible.slice(0, cut).trimEnd() + "…";
}

function safePrivateText(value: string) {
    const findings = inspectSecretText(value.normalize("NFKC").replace(/\p{Cf}/gu, ""));
    return findings === "tooLong" || findings.length ? "[valeur masquée]" : value;
}

function makeSections(rows: Row[], channel: string, privateConversation = false): Section[] {
    const sections: Section[] = [];
    for (const row of rows.slice(0, limit).reverse()) {
        if (!isSnowflake(row?.id) || row.channel !== channel || typeof row.content !== "string") continue;
        const text = previewText(privateConversation ? safePrivateText(row.content) : row.content);
        if (!text) continue;
        const title = typeof row.author === "string" ? stripControls(row.author.slice(0, 80)).replace(/\s+/gu, " ").trim() : "";
        sections.push({ type: "text", title: (privateConversation ? safePrivateText(title) : title) || "Message", text });
    }
    return sections;
}

export function registerPreviewMessage(host: Host, defaults: { enabled?: boolean; includeDms?: boolean; } = {}) {
    const { ui, stores } = host;
    if (typeof ui.addMenuAction !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof stores?.sql !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const read = stores.sql.bind(stores);
    const sleep = host.sleep.bind(host);
    let active = true;
    let account: string | null | undefined;
    let request: object | undefined;
    let page: RevocablePage | undefined;
    const settings = host.settings.define({
        previewMessageEnabled: { type: "switch", title: "Aperçu des conversations", default: defaults.enabled === true, onChange: invalidate },
        previewMessageIncludeDms: {
            type: "switch", title: "Aperçus des conversations privées depuis le menu utilisateur",
            default: defaults.includeDms === true, onChange: invalidate
        }
    });

    function invalidate() {
        request = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function getPlace() {
        try { return currentPlace(); } catch { return; }
    }

    function select(context: MenuContext): Selection | undefined {
        if (!active || settings.previewMessageEnabled !== true || context.target !== "channel"
            || !isSnowflake(context.id) || context.channelId !== context.id || !isSnowflake(context.currentUserId)
            || (account !== undefined && account !== context.currentUserId)) return;
        const place = getPlace();
        if (!isSnowflake(place?.guildId) || !isSnowflake(place.channelId) || place.currentUserId !== context.currentUserId
            || (context.guildId !== undefined && context.guildId !== place.guildId)) return;
        return { channel: context.id, account: context.currentUserId, foreground: place.channelId, guild: place.guildId };
    }

    function isCurrent(selection: Selection, ticket: object) {
        const place = getPlace();
        return active && settings.previewMessageEnabled === true && request === ticket
            && (account === undefined || account === selection.account) && place?.currentUserId === selection.account
            && place.guildId === selection.guild && place.channelId === selection.foreground;
    }

    function selectPrivate(context: MenuContext): PrivateSelection | undefined {
        if (!active || settings.previewMessageEnabled !== true || settings.previewMessageIncludeDms !== true || context.target !== "user"
            || !isSnowflake(context.id) || !isSnowflake(context.currentUserId) || context.id === context.currentUserId
            || (context.userId != null && context.userId !== context.id) || context.guildId != null
            || (account !== undefined && account !== context.currentUserId)) return;
        const place = getPlace();
        if (place?.currentUserId !== context.currentUserId || place.guildId != null || (place.channelId != null && !isSnowflake(place.channelId))
            || (context.channelId != null && context.channelId !== place.channelId)) return;
        return { peer: context.id, account: context.currentUserId, foreground: place.channelId ?? null };
    }

    function isCurrentPrivate(selection: PrivateSelection, ticket: object) {
        const place = getPlace();
        return active && settings.previewMessageEnabled === true && settings.previewMessageIncludeDms === true && request === ticket
            && (account === undefined || account === selection.account) && place?.currentUserId === selection.account
            && place.guildId == null && (place.channelId ?? null) === selection.foreground;
    }

    async function expire(opened: RevocablePage) {
        try { await sleep(pageLifetimeMs); }
        finally {
            if (page === opened) invalidate();
        }
    }

    function showSections(sections: Section[], current: () => boolean, title: string, empty: string) {
        if (!current()) return;
        if (!sections.length) {
            ui.toast?.(empty);
            return;
        }
        const opened = open({ title, sections });
        if (!current()) {
            opened.revoke();
            return;
        }
        page = opened;
        void expire(opened).catch(() => undefined);
    }

    async function preview(context: MenuContext) {
        const selected = select(context);
        if (!selected) return;
        invalidate();
        const ticket = request = {};
        const channelKey = selected.channel.padStart(20, "0");
        const guildKey = selected.guild.padStart(20, "0");
        if (!isCurrent(selected, ticket)) return;
        try {
            const rows = await read<Row>(recentTextSql, selected.account, guildKey + ":" + channelKey, channelKey, selected.channel, selected.guild);
            showSections(makeSections(rows, selected.channel), () => isCurrent(selected, ticket),
                "Aperçu de la conversation", "Aucun message texte récent en cache dans ce salon.");
        } catch {
            if (isCurrent(selected, ticket)) ui.toast?.("Aperçu indisponible sur cet appareil.");
        }
    }

    async function previewPrivate(context: MenuContext) {
        const selected = selectPrivate(context);
        if (!selected) return;
        invalidate();
        const ticket = request = {};
        const current = () => isCurrentPrivate(selected, ticket);
        try {
            const result = await readPrivateConversationPreview({ sql: read }, selected, current);
            if (!current()) return;
            showSections(result ? makeSections(result.rows, result.channelId, true) : [], current,
                "Aperçu de la conversation privée", "Aucun message texte récent en cache pour ce contact.");
        } catch { if (current()) ui.toast?.("Aperçu privé indisponible sur cet appareil."); }
    }

    const removeChannel = ui.addMenuAction({
        target: "channel",
        label: "Aperçu de la conversation",
        visible: context => Boolean(select(context)),
        onPress(context) { void preview(context); }
    });
    const removePrivate = ui.addMenuAction({
        target: "user",
        label: "Aperçu de la conversation privée",
        visible: context => Boolean(selectPrivate(context)),
        onPress(context) { void previewPrivate(context); }
    });
    host.onAccountSwitch(id => {
        account = isSnowflake(id) ? id : null;
        invalidate();
    });
    host.onUnload(() => {
        active = false;
        invalidate();
        for (const remove of [removeChannel, removePrivate]) {
            try { remove?.(); } catch { }
        }
    });

    return { title: "Aperçu des conversations", description: "Ouvre les messages texte récents du cache depuis le menu d’un salon ou d’un contact." };
}
