/*
 * Midnightcord port of RelationshipNotifier by nick.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, messageLogCacheRetryMs, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";
import type { MessageLogArchiveStorage } from "./message-logger-archive.mts";

type Kind = "relationship" | "guild" | "group";
type Entry = { type: number; name: string };
type CountRow = { owner?: unknown; count?: unknown };
type Row = { owner?: unknown; id?: unknown; type?: unknown; name?: unknown };
type GatewayEvent = { id?: unknown; type?: unknown; unavailable?: unknown; guild_id?: unknown; user?: { id?: unknown; }; relationships?: unknown; };
type Defaults = { enabled?: boolean; notices?: boolean; friends?: boolean; friendRequestCancels?: boolean; servers?: boolean; groups?: boolean };
type Setting = `relationshipNotifier${"Enabled" | "Notices" | "Friends" | "FriendRequestCancels" | "Servers" | "Groups" | "HistoryEnabled" | "Offline"}`;
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Action = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Action[]; };
type HistoryEntry = { at: number; body: string; };
type HistoryPage = { revoke(): void; };
type History = { account: string; expiresAt: number; entries: HistoryEntry[]; view?: { page: HistoryPage; position: number; }; };
interface Host {
    settings: { define(schema: Partial<Record<Setting, Switch>> & {
        relationshipNotifierOpenHistory?: { type: "button"; title: string; onPress(): void; };
    }): Partial<Record<Setting, boolean>>; };
    stores?: MessageLogStores;
    storage?: Pick<MessageLogArchiveStorage, "get" | "set" | "delete">;
    sleep?(milliseconds: number): Promise<void>;
    gateway?: Partial<Record<"ready" | "relationshipAdd" | "relationshipUpdate" | "relationshipRemove" | "guildCreate" | "guildDelete" | "channelCreate" | "channelDelete", unknown>>;
    hook?(signal: unknown, callbacks: { after(payload: GatewayEvent, ok: boolean): void; }): void;
    discord?: { onRequest?(filter: { method: "DELETE"; pathPrefix: string; }, handler: (request: { path: string; }) => void): () => void; };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId?: string | null; };
        notify?(options: { title: string; body: string; durationMs?: number; }): () => void;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): HistoryPage;
        toast?(text: string): void;
    };
}

const title = "Alertes de relations et de départs";
const historyTitle = "Historique des relations";
const capacity = 1_500;
const offlineKey = "relationship-notifier.last-session.v1";
const offlineLifetime = 7 * 86400_000;
const maxNotices = 5;
const maxHistoryEntries = 32;
const historyPageSize = 8;
const historyLifetime = 30 * 60_000;
const ownRemovalMs = 60_000;
const ownRemovalRoutes = [
    ["relationship", "/users/@me/relationships/"],
    ["guild", "/users/@me/guilds/"],
    ["group", "/channels/"]
] as const;
const owner = `owner AS (
    SELECT ?1 AS account FROM meta WHERE k = 'me' AND JSON_EXTRACT(${logCacheDocument}, '$.id') = ?1
)`;
const available = `COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'`;
const groupPrefix = "00000000000000000000:";
const sources = {
    relationship: {
        table: "relationships", key: "k", id: "JSON_EXTRACT(doc, '$.id')",
        type: "JSON_EXTRACT(doc, '$.type')",
        name: "COALESCE(JSON_EXTRACT(doc, '$.user.global_name'), JSON_EXTRACT(doc, '$.user.username'))",
        filter: `JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (1, 3)
            AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR JSON_EXTRACT(doc, '$.user.id') = id)`
    },
    guild: {
        table: "guilds", key: "k", id: "COALESCE(JSON_EXTRACT(doc, '$.properties.id'), JSON_EXTRACT(doc, '$.id'))",
        type: "0", name: "COALESCE(JSON_EXTRACT(doc, '$.properties.name'), JSON_EXTRACT(doc, '$.name'))",
        filter: "COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')"
    },
    group: {
        table: "channels", key: "SUBSTR(k, 22)", id: "JSON_EXTRACT(doc, '$.id')",
        type: "3", name: "JSON_EXTRACT(doc, '$.name')",
        filter: `JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') = 3
            AND COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
            AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
            AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
                AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & 131072) = 0))`
    }
} as const;

function scopeKeys(kind: Kind, exact: boolean) {
    if (exact) return "k IN (?2, ?3)";
    if (kind === "group") return `k >= '${groupPrefix}' AND k < '00000000000000000000;' AND LENGTH(k) = 41`;
    return "LENGTH(k) BETWEEN 17 AND 20";
}

function membersQuery(kind: Kind, exact: boolean) {
    const source = sources[kind];
    return `WITH ${owner}, documents AS (
        SELECT LTRIM(${source.key}, '0') AS key_id, ${logCacheDocument} AS doc FROM ${source.table}
        WHERE ${scopeKeys(kind, exact)} AND EXISTS (SELECT 1 FROM owner)
    ), identities AS (
        SELECT key_id, ${source.id} AS id, doc, COUNT(*) OVER (PARTITION BY key_id) AS instances
        FROM documents
    ), members AS (
        SELECT id, ${source.type} AS type, SUBSTR(${source.name}, 1, 100) AS name FROM identities
        WHERE id = key_id AND id <> ?1 AND instances = 1 AND ${available} AND ${source.filter}
        ORDER BY id LIMIT ${exact ? 1 : capacity + 1}
    )
    SELECT account AS owner, NULL AS id, NULL AS type, NULL AS name FROM owner
    UNION ALL SELECT NULL, id, type, name FROM members`;
}

function absenceQuery(kind: Kind) {
    // A row we cannot parse, a different account, and a temporary outage are not proof of removal.
    return `WITH ${owner}
    SELECT account AS owner, (SELECT COUNT(*) FROM ${sources[kind].table} WHERE ${scopeKeys(kind, true)}) AS count FROM owner`;
}

function keys(kind: Kind, id: string) {
    const padded = kind === "group" ? logCacheKey("0", id) : id.padStart(20, "0");
    return [padded, kind === "group" ? padded : id];
}

function decode(kind: Kind, account: string, rows: Row[], exact?: string) {
    if (!Array.isArray(rows) || rows[0]?.owner !== account || rows[0].id !== null
        || rows.length > (exact ? 2 : capacity + 1)) return;
    const entries = new Map<string, Entry>();
    for (const { id, type, name } of rows.slice(1)) {
        const accepted = typeof type === "number" && (kind === "relationship" ? type === 1 || type === 3 : type === (kind === "guild" ? 0 : 3));
        if (!isSnowflake(id) || id === account || (exact && id !== exact) || !accepted || entries.has(id)) continue;
        const label = typeof name === "string" && !/[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u.test(name) ? name.trim() : "";
        entries.set(id, { type, name: label });
    }
    return entries;
}

function removalText(kind: Kind, entry: Entry) {
    if (kind === "guild") return entry.name ? `« ${entry.name} » ne figure plus dans tes serveurs.` : "Un serveur a été retiré de ta liste.";
    if (kind === "group") return entry.name ? `« ${entry.name} » ne figure plus dans tes groupes privés.` : "Un groupe privé a été retiré de ta liste.";
    if (entry.type === 3) return entry.name ? `La demande d’ami de ${entry.name} n’est plus en attente.` : "Une demande d’ami reçue n’est plus en attente.";
    return entry.name ? `${entry.name} ne figure plus dans ta liste d’amis.` : "Une personne a été retirée de ta liste d’amis.";
}

// A sparse gateway event or a cache still catching up cannot establish an absence.
function readyRelations(account: string, rows: unknown) {
    if (!Array.isArray(rows) || rows.length > capacity * 4) return;
    const result = new Map<string, number>();
    for (const row of rows) {
        const id = row?.id ?? row?.user?.id;
        if (!isSnowflake(id) || id === account || result.has(id) || !Number.isInteger(row.type)
            || (row.user?.id != null && row.user.id !== id)) return;
        if (row.type === 1 || row.type === 3) result.set(id, row.type);
    }
    return result;
}

export function registerRelationshipNotifier(host: Host, defaults: Defaults = {}, now = Date.now) {
    const { gateway, stores, ui, hook } = host;
    if (!gateway || typeof hook !== "function" || typeof stores?.sql !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.notify !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const subscriptions = [
        { kind: "relationship", removal: gateway.relationshipRemove, additions: [gateway.relationshipAdd, gateway.relationshipUpdate] },
        { kind: "guild", removal: gateway.guildDelete, additions: [gateway.guildCreate] },
        { kind: "group", removal: gateway.channelDelete, additions: [gateway.channelCreate] }
    ] as const;
    const supported = subscriptions.filter(({ removal }) => removal != null);
    if (!supported.length) return;
    const supports = (kind: Kind) => supported.some(item => item.kind === kind);
    const getPlace = ui.currentPlace.bind(ui);
    const notify = ui.notify.bind(ui);
    const cache = stores;
    const sleep = typeof host.sleep === "function" ? host.sleep.bind(host) : undefined;
    const openHistoryPage = supports("relationship") && sleep && ui.supportsRevocablePageOnClose === true && typeof ui.openRevocablePage === "function"
        ? ui.openRevocablePage.bind(ui) : undefined;
    const shown = new Map<string, () => void>();
    const ownRemovals = new Map<string, { account: string; at: number; }>();
    const tracked = new Map<Kind, Map<string, Entry>>();
    const pending = new Map<string, { removed: boolean; }>();
    let expectedAccount: string | null | undefined;
    let trackedAccount: string | undefined;
    let active = true;
    let generation = 0;
    let history: History | undefined;
    let historyConsent = {};
    const storage = supports("relationship") && gateway.ready != null && typeof host.storage?.get === "function"
        && typeof host.storage.set === "function" && typeof host.storage.delete === "function" ? host.storage : undefined;
    let savingAccount: string | undefined;
    const settings = host.settings.define({
        relationshipNotifierEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: reset },
        ...(storage && { relationshipNotifierOffline: {
            type: "switch", title: "Comparer les amis et invitations à la reconnexion (identifiants locaux, 7 jours)", default: false, onChange: reset
        } }),
        relationshipNotifierNotices: {
            type: "switch", title: "Laisser les alertes de départ affichées", default: defaults.notices === true, onChange: reset
        },
        ...(supports("relationship") && {
            relationshipNotifierFriends: {
                type: "switch", title: "Alerter pour les amis retirés", default: defaults.friends !== false, onChange: reset
            },
            relationshipNotifierFriendRequestCancels: {
                type: "switch", title: "Alerter pour les demandes d’ami reçues retirées",
                default: defaults.friendRequestCancels !== false, onChange: reset
            }
        }),
        ...(supports("guild") && { relationshipNotifierServers: {
            type: "switch", title: "Alerter pour les serveurs retirés", default: defaults.servers !== false, onChange: reset
        } }),
        ...(supports("group") && { relationshipNotifierGroups: {
            type: "switch", title: "Alerter pour les groupes privés retirés", default: defaults.groups !== false, onChange: reset
        } }),
        ...(openHistoryPage && {
            relationshipNotifierHistoryEnabled: {
                type: "switch", title: "Conserver un historique local des relations", default: false, onChange: revokeHistory
            },
            relationshipNotifierOpenHistory: { type: "button", title: historyTitle, onPress: openHistory }
        })
    });

    function foreground() {
        if (!active || settings.relationshipNotifierEnabled !== true) return;
        try {
            const id = getPlace()?.currentUserId;
            if (isSnowflake(id) && (expectedAccount === undefined || expectedAccount === id)) return id;
        } catch { }
    }

    function categoryEnabled(kind: Kind, type?: number) {
        if (kind === "guild") return settings.relationshipNotifierServers === true;
        if (kind === "group") return settings.relationshipNotifierGroups === true;
        return (type !== 3 && settings.relationshipNotifierFriends === true)
            || (type !== 1 && settings.relationshipNotifierFriendRequestCancels === true);
    }

    function eraseHistory() {
        const previous = history;
        history = undefined;
        if (!previous) return;
        previous.entries.length = 0;
        try { previous.view?.page.revoke(); } catch { }
        previous.view = undefined;
    }

    function revokeHistory() {
        historyConsent = {};
        eraseHistory();
    }

    function historyAccount() {
        return settings.relationshipNotifierHistoryEnabled === true ? foreground() : undefined;
    }

    function currentHistory(expected: History) {
        return history === expected && historyAccount() === expected.account && now() < expected.expiresAt;
    }

    function historyFor(account: string) {
        if (!openHistoryPage || !sleep || historyAccount() !== account) return;
        if (history && currentHistory(history)) return history;
        eraseHistory();
        const start = now();
        if (!Number.isFinite(start)) return;
        const session: History = history = { account, expiresAt: start + historyLifetime, entries: [] };
        const expire = () => { if (history === session) eraseHistory(); };
        void Promise.resolve().then(() => sleep(historyLifetime)).then(expire, expire);
        return session;
    }

    function showHistory(expected: History, position: number) {
        if (!openHistoryPage || !currentHistory(expected)) {
            if (history === expected) eraseHistory();
            return;
        }
        const previous = expected.view;
        const start = position * historyPageSize;
        const sections: Section[] = [];
        for (const entry of expected.entries.slice(start, start + historyPageSize)) {
            sections.push({ type: "text", title: new Date(entry.at).toISOString().slice(0, 16).replace("T", " ") + " UTC", text: entry.body });
        }
        if (sections.length === 0) sections.push({ type: "text", text: "Aucun retrait confirmé pendant cette période." });
        const buttons: Action[] = [];
        let next: HistoryPage | undefined;
        const step = (label: string, page: number) => ({
            label, onPress() { if (expected.view?.page === next) showHistory(expected, page); }
        });
        if (position > 0) buttons.push(step("Précédente", position - 1));
        if (start + historyPageSize < expected.entries.length) buttons.push(step("Suivante", position + 1));
        if (buttons.length) sections.push({ type: "buttons", buttons });
        try {
            next = openHistoryPage({
                title: historyTitle, sections,
                onClose() { if (next && expected.view?.page === next) expected.view = undefined; }
            });
            if (!currentHistory(expected)) { next.revoke(); return; }
            expected.view = { page: next, position };
            previous?.page.revoke();
        } catch { }
    }

    function openHistory() {
        const account = historyAccount();
        const expected = account && historyFor(account);
        if (expected) showHistory(expected, 0);
        else ui.toast?.("Active l’historique local des relations dans les réglages Midnightcord.");
    }

    function rememberRemoval(account: string, entry: Entry) {
        const expected = historyFor(account);
        const at = now();
        if (!expected || !currentHistory(expected) || !Number.isFinite(at)) return;
        const body = removalText("relationship", { type: entry.type, name: safeProfileName(entry.name) ?? "" });
        expected.entries.unshift({ at, body });
        if (expected.entries.length > maxHistoryEntries) expected.entries.pop();
        if (expected.view) showHistory(expected, expected.view.position);
    }

    function dismiss(key: string) {
        const close = shown.get(key);
        shown.delete(key);
        try { close?.(); } catch { }
    }

    function invalidate() {
        generation++;
        ownRemovals.clear();
        trackedAccount = undefined;
        tracked.clear();
        pending.clear();
        for (const key of shown.keys()) dismiss(key);
    }

    function saveRelations(account: string, entries: Map<string, Entry>) {
        if (savingAccount !== account || !storage || foreground() !== account || !settings.relationshipNotifierOffline) return;
        const ids = Array.from(entries, ([id, entry]) => ({ id, type: entry.type })).filter(row => categoryEnabled("relationship", row.type));
        storage.set(offlineKey, JSON.stringify({ account, at: now(), ids }));
    }

    function compareRelations(account: string, entries: Map<string, Entry>, ready?: Map<string, number>) {
        if (!storage || !settings.relationshipNotifierOffline) return;
        const raw = storage.get(offlineKey);
        let previous: Map<string, number> | undefined;
        if (typeof raw === "string" && raw.length <= 100_000) {
            try {
                const data = JSON.parse(raw);
                if (data.account === account && Number.isSafeInteger(data.at) && data.at <= now() && now() - data.at < offlineLifetime)
                    previous = readyRelations(account, data.ids);
            } catch { }
        }
        if (previous && !ready && savingAccount !== account) return;
        if (ready && (ready.size !== entries.size || Array.from(ready).some(([id, type]) => entries.get(id)?.type !== type))) return;
        savingAccount = account;
        saveRelations(account, entries);
        if (!previous || !ready) return;
        let friends = 0, requests = 0;
        for (const [id, type] of previous) {
            if (ready.has(id) || !categoryEnabled("relationship", type)) continue;
            if (type === 1) friends++;
            else requests++;
        }
        if (friends || requests) shown.set("offline", notify({
            title, body: `Depuis la dernière connexion, amis absents de la liste : ${friends}. Invitations reçues disparues : ${requests}.`
        }));
    }

    async function baseline(kind: Kind, account: string, version: number, ready?: Map<string, number>) {
        if (!categoryEnabled(kind)) return;
        const rows = await cache.sql<Row>(membersQuery(kind, false), account);
        if (version !== generation || foreground() !== account || tracked.has(kind)) return;
        const entries = decode(kind, account, rows);
        if (entries) tracked.set(kind, entries);
        if (kind === "relationship" && entries && entries.size === rows.length - 1) compareRelations(account, entries, ready);
    }

    function reset() { reload(); }

    function reload(ready?: Map<string, number>) {
        invalidate();
        if (history && historyAccount() !== history.account) revokeHistory();
        const version = generation;
        // The desktop suite registers settings first, then attaches the persisted values.
        void Promise.resolve().then(() => {
            const account = foreground();
            if (version !== generation) return;
            if (!settings.relationshipNotifierEnabled || !settings.relationshipNotifierOffline || !categoryEnabled("relationship")) {
                savingAccount = undefined;
                try { storage?.delete(offlineKey); } catch { }
            }
            if (!account) return;
            trackedAccount = account;
            for (const { kind } of supported) void baseline(kind, account, version, ready).catch(() => undefined);
        });
    }

    function eventId(kind: Kind, event: GatewayEvent, removed: boolean) {
        if (!isSnowflake(event?.id)) return;
        if (kind === "guild" && event.unavailable != null && event.unavailable !== false) return;
        if (kind === "group" && (event.type !== 3 || event.guild_id != null)) return;
        if (kind === "relationship" && removed && event.type != null && event.type !== 1 && event.type !== 3) return;
        return event.id;
    }

    async function change(kind: Kind, event: GatewayEvent, removed: boolean) {
        const account = foreground();
        const id = eventId(kind, event, removed);
        if (!account || trackedAccount !== account || !id || id === account || !categoryEnabled(kind)) return;
        const entries = tracked.get(kind);
        if (!entries) return;
        const previous = entries.get(id);
        const key = `${kind}:${id}`;
        if (removed && (!previous || !categoryEnabled(kind, previous.type)
            || (kind === "relationship" && event.type != null && event.type !== previous.type))) return;
        if (removed && pending.get(key)?.removed) return;
        const historyApproval = removed && kind === "relationship" && historyAccount() === account ? historyConsent : undefined;
        if (historyApproval && history && !currentHistory(history)) eraseHistory();
        const previousHistory = history;
        const token = { removed };
        pending.set(key, token);
        const current = () => foreground() === account && tracked.get(kind) === entries && pending.get(key) === token;
        const args = keys(kind, id);
        try {
            if (!removed) {
                const rows = await cache.sql<Row>(membersQuery(kind, true), account, ...args);
                if (!current()) return;
                const decoded = decode(kind, account, rows, id);
                if (!decoded) return;
                const entry = decoded.get(id);
                if (entry && (entries.has(id) || entries.size < capacity)) entries.set(id, entry);
                else if (kind === "relationship" && event.type != null && event.type !== 1 && event.type !== 3) entries.delete(id);
                if (kind === "relationship") saveRelations(account, entries);
                return;
            }

            // Gateway callbacks can also belong to a hidden connected account. Only a
            // confirmed change in the foreground account's own cache can issue an alert.
            const query = absenceQuery(kind);
            let rows = await cache.sql<CountRow>(query, account, ...args);
            if (rows[0]?.owner === account && typeof rows[0].count === "number" && rows[0].count > 0 && current() && host.sleep) {
                await host.sleep(messageLogCacheRetryMs);
                if (!current()) return;
                rows = await cache.sql<CountRow>(query, account, ...args);
            }
            if (!previous || !current() || !categoryEnabled(kind, previous.type)
                || rows.length !== 1 || rows[0]?.owner !== account || rows[0].count !== 0) return;
            entries.delete(id);
            if (kind === "relationship") {
                try { saveRelations(account, entries); } catch { }
            }
            const own = ownRemovals.get(key);
            ownRemovals.delete(key);
            if (own?.account === account && now() - own.at >= 0 && now() - own.at < ownRemovalMs) return;
            if (historyApproval && historyApproval === historyConsent && (!previousHistory || currentHistory(previousHistory))) {
                try { rememberRemoval(account, previous); } catch { }
            }
            if (shown.has(key)) dismiss(key);
            if (shown.size >= maxNotices) {
                const oldest = shown.keys().next().value;
                if (oldest) dismiss(oldest);
            }
            shown.set(key, notify({
                title, body: removalText(kind, previous),
                ...(settings.relationshipNotifierNotices === true && { durationMs: 0 })
            }));
        } catch { } finally {
            if (pending.get(key) === token) pending.delete(key);
        }
    }

    for (const { kind, removal, additions } of supported) {
        hook(removal, { after: (payload, ok) => { if (ok) void change(kind, payload, true); } });
        for (const addition of additions) {
            if (addition != null) hook(addition, { after: (payload, ok) => { if (ok) void change(kind, payload, false); } });
        }
    }
    const onRequest = typeof host.discord?.onRequest === "function" ? host.discord.onRequest.bind(host.discord) : undefined;
    const stopRequests = onRequest ? ownRemovalRoutes.filter(([kind]) => supports(kind)).flatMap(([kind, pathPrefix]) => {
        try {
            return [onRequest({ method: "DELETE", pathPrefix }, ({ path }) => {
                const id = typeof path === "string" ? path.slice(pathPrefix.length) : undefined;
                const account = foreground();
                if (!active || !account || !isSnowflake(id)) return;
                if (ownRemovals.size >= maxNotices * 8) ownRemovals.clear();
                ownRemovals.set(`${kind}:${id}`, { account, at: now() });
            })];
        } catch { return []; }
    }) : [];
    if (gateway.ready != null) hook(gateway.ready, { after: (payload, ok) => {
        const account = payload?.user?.id;
        if (!ok || !isSnowflake(account)) return;
        const version = generation;
        const ready = settings.relationshipNotifierOffline ? readyRelations(account, payload.relationships) : undefined;
        const refresh = () => { if (version === generation && foreground() === account) reload(ready); };
        if (host.sleep) void host.sleep(messageLogCacheRetryMs).then(refresh).catch(() => undefined);
        else refresh();
    } });
    host.onAccountSwitch(account => { expectedAccount = account; savingAccount = undefined; revokeHistory(); reset(); });
    const dispose = () => {
        active = false;
        revokeHistory();
        invalidate();
        for (const stop of stopRequests) {
            try { stop(); } catch { }
        }
    };
    host.onUnload(dispose);
    reset();
    return { title, dispose, ...(openHistoryPage && { buttons: [{ label: historyTitle, onPress: openHistory }] }) };
}
