/*
 * Midnightcord port of Ghosted by vei, sadan, justjxke and iamme.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ghostedAgeChoices, isGhostedAge } from "./ghosted-options.mjs";
import { logCacheDocument, logCacheKey, messageLogCacheRetryMs, nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type Badge = (() => void) & { update(patch: { label: string; }): void; };
type Row = { owner?: unknown; channel?: unknown; kind?: unknown; name?: unknown; author?: unknown; bot?: unknown; last?: unknown; };
type Entry = { channel: string; group: boolean; name: string; bot: boolean; last: string; timestamp: number; };
type Snapshot = { account: string; entries: Entry[]; truncated: boolean; };
type MessageChange = { guild_id?: unknown; channel_type?: unknown; };
type Settings = {
    readonly ghostedEnabled: boolean;
    readonly ghostedShowIndicator: boolean;
    readonly ghostedIgnoreGroupDms: boolean;
    readonly ghostedIgnoreBots: boolean;
    readonly ghostedExemptedChannels: string;
    readonly ghostedMaxInactiveTimeMs: string;
};
type Defaults = {
    enabled?: boolean; showIndicator?: boolean; ignoreGroupDms?: boolean; ignoreBots?: boolean;
    exemptedChannels?: string; maxInactiveTimeMs?: number;
};
interface Host {
    settings: { define(schema: {
        ghostedEnabled: Switch;
        ghostedShowIndicator: Switch;
        ghostedIgnoreGroupDms: Switch;
        ghostedIgnoreBots: Switch;
        ghostedExemptedChannels: { type: "text"; title: string; default: string; onChange(): void; };
        ghostedMaxInactiveTimeMs: { type: "select"; title: string; default: string; options: { label: string; value: string; }[]; onChange(): void; };
        ghostedOpen: { type: "button"; title: string; onPress(): void; };
    }): Settings; };
    stores?: { sql<T>(query: string, ...args: string[]): Promise<T[]>; };
    sleep?(milliseconds: number): Promise<void>;
    gateway?: { ready?: unknown; messageCreate?: unknown; messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (message: MessageChange) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): { currentUserId?: string | null; };
        addServerListButton?(spec: Button): Badge;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        copy?(text: string): void;
        toast?(message: string): void;
    };
}

const title = "Messages privés sans réponse";
const unavailable = "Impossible de vérifier les conversations dans le cache du compte actif.";
const maxEntries = 500;
const pageSize = 6;
const maxExclusions = 40;
const discordEpoch = 1420070400000;
const maximumAges = ghostedAgeChoices.map(({ label, value }) => ({ label, value: String(value) }));
const unsafeName = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;

function query(exact: boolean) {
    // Never infer the latest message from a partial history. Join the exact message ID named by
    // Discord's account-owned DM record. Return no message content to the plugin.
    return `
WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), verified AS (
    SELECT CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) AS id FROM owner WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?1
), channels_in_cache AS (
    SELECT SUBSTR(k, 22) AS padded, ${logCacheDocument} AS doc FROM channels
    WHERE ${exact ? "k = ?2" : "k >= '00000000000000000000:' AND k < '00000000000000000000;'"}
        AND LENGTH(k) = 41 AND SUBSTR(k, 22) NOT GLOB '*[^0-9]*' AND EXISTS (SELECT 1 FROM verified)
), direct_messages AS (
    SELECT padded, LTRIM(padded, '0') AS id, doc, JSON_EXTRACT(doc, '$.type') AS kind,
        CAST(JSON_EXTRACT(doc, '$.last_message_id') AS TEXT) AS last,
        CASE WHEN JSON_TYPE(doc, '$.recipients') = 'array'
            AND JSON_ARRAY_LENGTH(doc, '$.recipients') BETWEEN 1 AND 32
            THEN JSON_EXTRACT(doc, '$.recipients') END AS recipients
    FROM channels_in_cache
    WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = LTRIM(padded, '0')
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (1, 3)
        AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))
), latest AS (
    SELECT dm.id, dm.kind, dm.last, dm.recipients, dm.doc AS dm,
        CASE WHEN LENGTH(CAST(messages.v AS BLOB)) <= 262144 AND JSON_VALID(CAST(messages.v AS TEXT))
            THEN CAST(messages.v AS TEXT) END AS doc
    FROM direct_messages AS dm JOIN messages ON messages.k = dm.padded || ':' || SUBSTR('00000000000000000000' || dm.last, -20)
    WHERE LENGTH(dm.last) BETWEEN 17 AND 20 AND dm.last NOT GLOB '*[^0-9]*' AND SUBSTR(dm.last, 1, 1) <> '0'
), identified AS (
    SELECT latest.*, CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) AS author
    FROM latest
    WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = last AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = id
        AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.author.system'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') IN ('true', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
), scoped AS (
    SELECT id, kind, last, author, COALESCE(JSON_EXTRACT(doc, '$.author.bot'), 0) AS bot,
        CASE WHEN kind = 3 THEN SUBSTR(JSON_EXTRACT(dm, '$.name'), 1, 100)
            ELSE SUBSTR(COALESCE(JSON_EXTRACT(doc, '$.author.global_name'), JSON_EXTRACT(doc, '$.author.username')), 1, 80) END AS name
    FROM identified
    WHERE author <> ?1 AND recipients IS NOT NULL AND (kind = 3 OR JSON_ARRAY_LENGTH(recipients) = 1)
        AND EXISTS (SELECT 1 FROM JSON_EACH(identified.recipients) AS peer
            WHERE CAST(JSON_EXTRACT(CASE WHEN peer.type = 'object' THEN peer.value END, '$.id') AS TEXT) = identified.author)
    ORDER BY LENGTH(last) DESC, last DESC, id LIMIT ${exact ? 1 : maxEntries + 1}
)
SELECT id AS owner, NULL AS channel, NULL AS kind, NULL AS name, NULL AS author, NULL AS bot, NULL AS last FROM verified
UNION ALL SELECT NULL, id, kind, name, author, bot, last FROM scoped`;
}

const allSql = query(false);
const exactSql = query(true);

function ageLimit(value: string) {
    return maximumAges.some(age => age.value === value) ? Number(value) : 0;
}

function excludedChannels(value: unknown) {
    if (typeof value !== "string" || value.length > 1024) return;
    const ids = value.split(/[,\s]+/u).filter(Boolean);
    if (ids.length > maxExclusions || !ids.every(isSnowflake)) return;
    return new Set(ids);
}

function parseSnapshot(rows: Row[], account: string): Snapshot | undefined {
    if (!Array.isArray(rows) || rows.length < 1 || rows[0]?.owner !== account || rows[0].channel !== null
        || rows.length > maxEntries + 2) return;
    const entries: Entry[] = [];
    for (const { channel, kind, name, author, bot, last } of rows.slice(1, maxEntries + 1)) {
        if (!isSnowflake(channel) || !isSnowflake(last) || !isSnowflake(author) || author === account
            || (kind !== 1 && kind !== 3) || (bot !== 0 && bot !== 1)) continue;
        const label = typeof name === "string" && name.length <= 200 && !unsafeName.test(name) && name.trim();
        entries.push({
            channel, group: kind === 3, name: label || (kind === 3 ? "Groupe privé" : "Message privé"),
            bot: bot === 1, last, timestamp: Number(BigInt(last) >> 22n) + discordEpoch
        });
    }
    return { account, entries, truncated: rows.length === maxEntries + 2 };
}

export function registerGhosted(host: Host, defaults: Defaults = {}) {
    const { ui, stores, gateway } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.addServerListButton !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.copy !== "function" || typeof stores?.sql !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || typeof host.on !== "function" || gateway?.messageCreate == null || gateway.messageUpdate == null
        || gateway.messageDelete == null || gateway.messageDeleteBulk == null) return;
    const getPlace = ui.currentPlace.bind(ui);
    const addButton = ui.addServerListButton.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const sql = stores.sql.bind(stores);
    const sleep = host.sleep.bind(host);
    const dismissed = new Map<string, string>();
    let active = true;
    let notedAccount: string | null | undefined;
    let generation = 0;
    let snapshot: Snapshot | undefined;
    let badge: Badge | undefined;
    let page: Page | undefined;
    let wanted: { account: string; generation: number; } | undefined;
    let refreshPending = false;
    let reading: object | undefined;
    let dirty = false;
    let expiryPending = false;
    const defaultExclusions = defaults.exemptedChannels ?? "";
    const settings = host.settings.define({
        ghostedEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: refresh },
        ghostedShowIndicator: { type: "switch", title: "Afficher le compteur sous Accueil", default: defaults.showIndicator !== false, onChange: refresh },
        ghostedIgnoreGroupDms: { type: "switch", title: "Ignorer les groupes privés", default: defaults.ignoreGroupDms === true, onChange: refresh },
        ghostedIgnoreBots: { type: "switch", title: "Ignorer les bots", default: defaults.ignoreBots !== false, onChange: refresh },
        ghostedExemptedChannels: { type: "text", title: "Identifiants des conversations à exclure", default: excludedChannels(defaultExclusions) ? defaultExclusions : "", onChange: refresh },
        ghostedMaxInactiveTimeMs: {
            type: "select", title: "Ancienneté du dernier message", default: String(isGhostedAge(defaults.maxInactiveTimeMs) ? defaults.maxInactiveTimeMs : 0),
            options: maximumAges, onChange: refresh
        },
        ghostedOpen: { type: "button", title, onPress: browse }
    });

    function foreground() {
        if (!active || settings.ghostedEnabled !== true) return;
        try {
            const id = getPlace()?.currentUserId;
            if (isSnowflake(id) && (notedAccount === undefined || id === notedAccount)) return id;
        } catch { }
    }

    function notice(message: string) { try { ui.toast?.(message); } catch { } }
    function closePage() {
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }
    function clearBadge() {
        const previous = badge;
        badge = undefined;
        try { previous?.(); } catch { }
    }

    function filtered(list: Snapshot) {
        const excluded = excludedChannels(settings.ghostedExemptedChannels);
        if (!excluded) return [];
        const maxAge = ageLimit(settings.ghostedMaxInactiveTimeMs);
        const now = Date.now();
        return list.entries.filter(entry => !excluded.has(entry.channel) && (maxAge === 0 || now - entry.timestamp < maxAge)
            && !(entry.group && settings.ghostedIgnoreGroupDms) && !(entry.bot && settings.ghostedIgnoreBots)
            && dismissed.get(entry.channel) !== entry.last);
    }

    function updateBadge() {
        const entries = snapshot?.account === foreground() && snapshot ? filtered(snapshot) : [];
        if (settings.ghostedShowIndicator !== true || !entries.length) return clearBadge();
        const label = `MP sans réponse · ${entries.length}${snapshot?.truncated ? "+" : ""}`;
        try {
            if (badge) badge.update({ label });
            else {
                const mounted = addButton({ label, onPress() { if (badge === mounted) browse(); } });
                badge = mounted;
            }
        } catch { clearBadge(); }
    }

    function scheduleExpiry() {
        const maxAge = ageLimit(settings.ghostedMaxInactiveTimeMs);
        if (expiryPending || !badge || !snapshot || !maxAge || snapshot.account !== foreground()) return;
        const observed = filtered(snapshot);
        if (!observed.length) return;
        const next = Math.min(...observed.map(entry => entry.timestamp + maxAge));
        expiryPending = true;
        void sleep(Math.max(100, Math.min(60_000, next - Date.now()))).then(() => {
            expiryPending = false;
            updateBadge();
            scheduleExpiry();
        }, () => { expiryPending = false; });
    }

    function scheduleRefresh() {
        if ((settings.ghostedShowIndicator !== true && !wanted) || !foreground()
            || !excludedChannels(settings.ghostedExemptedChannels) || refreshPending) return;
        refreshPending = true;
        void sleep(messageLogCacheRetryMs).then(() => {
            refreshPending = false;
            void readCurrent();
        }, () => { refreshPending = false; });
    }

    function showWanted() {
        const request = wanted;
        wanted = undefined;
        if (!request || request.account !== foreground() || request.generation !== generation) return;
        if (!snapshot || request.account !== snapshot.account) return notice(unavailable);
        show(snapshot, 0);
    }

    async function readCurrent() {
        if (reading) { dirty = true; return; }
        const account = foreground();
        if (!account || !excludedChannels(settings.ghostedExemptedChannels)) return;
        const ticket = reading = {};
        const revision = generation;
        const current = () => reading === ticket && revision === generation && account === foreground();
        try {
            const next = parseSnapshot(await sql<Row>(allSql, account), account);
            if (!current()) return;
            snapshot = next;
            if (next) for (const entry of next.entries) {
                if (dismissed.has(entry.channel) && dismissed.get(entry.channel) !== entry.last) dismissed.delete(entry.channel);
            }
        } catch { if (current()) snapshot = undefined; }
        finally {
            if (reading === ticket) {
                if (current()) { updateBadge(); scheduleExpiry(); showWanted(); }
                reading = undefined;
                if (dirty) { dirty = false; scheduleRefresh(); }
            }
        }
    }

    function revoke() {
        generation++;
        wanted = undefined;
        snapshot = undefined;
        clearBadge();
        closePage();
    }

    function refresh() {
        revoke();
        if (settings.ghostedShowIndicator === true) void readCurrent();
    }

    function browse() {
        if (!active) return;
        if (settings.ghostedEnabled !== true) return notice("Active le suivi des messages privés dans les réglages Midnightcord.");
        const account = foreground();
        if (!account) return notice("Compte Discord actif indisponible.");
        if (!excludedChannels(settings.ghostedExemptedChannels)) return notice("Vérifie les identifiants des conversations à exclure.");
        wanted = { account, generation };
        void readCurrent();
    }

    function show(list: Snapshot, offset: number) {
        if (list.account !== foreground()) return;
        closePage();
        const viewGeneration = generation;
        const entries = filtered(list);
        const start = Math.min(offset, Math.max(0, Math.ceil(entries.length / pageSize) - 1) * pageSize);
        let panel: Page | undefined;
        let selecting = false;
        const current = () => panel && page === panel && viewGeneration === generation && list.account === foreground();
        const sections: Section[] = [{ type: "text", text: entries.length
            ? `${entries.length} ${entries.length === 1 ? "conversation" : "conversations"} · page ${start / pageSize + 1}/${Math.ceil(entries.length / pageSize)}`
            : "Aucune conversation sans réponse dans le cache du compte actif." }];
        if (list.truncated) sections.push({ type: "text", text: "Résultats limités aux 500 derniers messages privés repérés." });

        async function act(entry: Entry, dismiss: boolean) {
            if (!current() || selecting) return;
            selecting = true;
            try {
                const verified = parseSnapshot(await sql<Row>(exactSql, list.account, logCacheKey("", entry.channel)), list.account);
                if (!current()) return;
                if (!verified || !filtered(verified).some(row => row.channel === entry.channel && row.last === entry.last)) {
                    notice("Le dernier message de cette conversation a changé.");
                    return browse();
                }
                if (dismiss) {
                    dismissed.set(entry.channel, entry.last);
                    const oldest = dismissed.keys().next().value;
                    if (dismissed.size > maxEntries && oldest !== undefined) dismissed.delete(oldest);
                    updateBadge();
                    show(list, start);
                } else {
                    copy(`https://discord.com/channels/@me/${entry.channel}`);
                    notice("Lien du MP copié.");
                }
            } catch { if (current()) notice(unavailable); }
            finally { selecting = false; }
        }

        for (const entry of entries.slice(start, start + pageSize)) {
            const date = new Date(entry.timestamp).toISOString().slice(0, 10);
            sections.push({ type: "text", title: entry.name, text: `${entry.group ? "Groupe privé" : "Message privé"} · ${date}` });
            sections.push({ type: "buttons", buttons: [
                { label: "Copier le lien du MP", onPress() { void act(entry, false); } },
                { label: "Ignorer jusqu’au prochain message", onPress() { void act(entry, true); } }
            ] });
        }
        const nav: Button[] = [{ label: "Actualiser", onPress() { if (current()) browse(); } }];
        if (start > 0) nav.unshift({ label: "Précédente", onPress() { if (current()) show(list, start - pageSize); } });
        if (start + pageSize < entries.length) nav.push({ label: "Suivante", onPress() { if (current()) show(list, start + pageSize); } });
        sections.push({ type: "buttons", buttons: nav });
        try { panel = page = open({ title, sections, onClose() { if (panel && page === panel) closePage(); } }); }
        catch { notice("Impossible d’afficher les messages privés sans réponse."); }
    }

    function changed(event: MessageChange) {
        if (event?.guild_id != null || (event?.channel_type !== undefined && event.channel_type !== 1 && event.channel_type !== 3)) return;
        scheduleRefresh();
    }

    for (const event of [gateway.messageCreate, gateway.messageUpdate, gateway.messageDelete, gateway.messageDeleteBulk]) host.on(event, changed);
    if (gateway.ready != null) host.on(gateway.ready, scheduleRefresh);
    host.onAccountSwitch(id => {
        notedAccount = isSnowflake(id) ? id : null;
        dismissed.clear();
        revoke();
        scheduleRefresh();
    });
    host.onUnload(() => {
        active = false;
        dismissed.clear();
        revoke();
    });
    return {
        title: "Ghosted",
        description: "Repère les messages privés dont le dernier message vient d’un autre participant.",
        enabledSetting: "ghostedEnabled" as const,
        buttons: [{ label: title, onPress: browse }],
        refresh
    };
}
