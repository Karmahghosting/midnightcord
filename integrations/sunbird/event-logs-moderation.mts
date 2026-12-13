/* Midnightcord port of the EventLogs server moderation entries. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import { classifyEventLogsTimeout, decodeEventLogsTimeout, eventLogsTimeoutLabels } from "./event-logs-timeouts.mts";
import {
    logCacheDocument, logCacheKey, logScopeArgs, sameLogScope, verifiedLogChannel, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type Response = { status: number; ok: boolean; text(): string; };
interface Host {
    settings: { define(schema: { eventLogsModerationOpen: { type: "button"; title: string; onPress(): void; }; }): unknown; };
    stores?: MessageLogStores;
    discord?: { getForForeground?(account: string, path: string): Promise<Response>; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
}

const title = "Journal de modération du serveur";
const actions = { 20: "Expulsion", 22: "Bannissement", 23: "Bannissement levé" } as const;
const memberUpdate = 24;
type Action = keyof typeof actions | typeof memberUpdate;
type Entry = { id: string; title: string; at: number; name?: string; deadline?: number; };
type Journal = { scope: MessageLogScope; expires: number; entries: Entry[]; };
type View = { opened?: Page; };
type PermissionRow = { owner: unknown; count: unknown; id: unknown; permissions: unknown; };
const actionTypes = [20, 22, 23, memberUpdate] as const;
const discordEpoch = 1_420_070_400_000;
const maxAge = 45 * 24 * 60 * 60_000;
const maxTimeoutDuration = 28 * 24 * 60 * 60_000 + 5_000;
const maxChanges = 32;
const maxResponse = 128 * 1024;
const requestLimit = 10;
const maxRoles = 250;
const lifetime = 5 * 60_000;
const pageSize = 6;
const moderationBits = (1n << 7n) | (1n << 3n); // VIEW_AUDIT_LOG or ADMINISTRATOR
const permissionDecimal = /^(?:0|[1-9]\d{0,38})(?![\s\S])/u;

const auditPermissionSql = verifiedLogChannel + `, guild_doc AS (
    SELECT ${logCacheDocument} AS doc FROM guilds WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), member_doc AS (
    SELECT ${logCacheDocument} AS doc FROM members WHERE k = ?6 AND EXISTS (SELECT 1 FROM scope)
), membership AS (
    SELECT JSON_EXTRACT(doc, '$.roles') AS roles FROM member_doc
    WHERE COALESCE(JSON_EXTRACT(doc, '$.user_id'), JSON_EXTRACT(doc, '$.user.id')) = ?1
        AND COALESCE(JSON_EXTRACT(doc, '$.user_id'), ?1) = ?1
        AND COALESCE(JSON_EXTRACT(doc, '$.user.id'), ?1) = ?1
        AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.pending'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND EXISTS (SELECT 1 FROM scope CROSS JOIN channel
            WHERE COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'null') IN ('null', 'false')
                AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'null') IN ('null', 'false')
                AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
                AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'null') IN ('null', 'false')
                AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'null') IN ('null', 'false'))
        AND JSON_TYPE(doc, '$.roles') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.roles') <= ${maxRoles}
), guild_data AS (
    SELECT COALESCE(JSON_EXTRACT(doc, '$.properties.owner_id'), JSON_EXTRACT(doc, '$.owner_id')) AS owner,
        CASE WHEN JSON_TYPE(doc, '$.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.roles')
            WHEN JSON_TYPE(doc, '$.properties.roles') IN ('array', 'object') THEN JSON_EXTRACT(doc, '$.properties.roles') END AS roles
    FROM guild_doc
    WHERE COALESCE(JSON_EXTRACT(doc, '$.properties.id'), JSON_EXTRACT(doc, '$.id')) = ?4
        AND COALESCE(JSON_EXTRACT(doc, '$.properties.id'), ?4) = ?4 AND COALESCE(JSON_EXTRACT(doc, '$.id'), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.properties.unavailable'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_EXTRACT(doc, '$.properties.owner_id'), JSON_EXTRACT(doc, '$.owner_id')) =
            COALESCE(JSON_EXTRACT(doc, '$.owner_id'), JSON_EXTRACT(doc, '$.properties.owner_id'))
), assigned AS (
    SELECT ?4 AS id
    UNION ALL SELECT CAST(item.value AS TEXT) FROM membership CROSS JOIN JSON_EACH(membership.roles) AS item
        WHERE item.type IN ('text', 'integer') AND CAST(item.value AS TEXT) <> ?4
), role_data AS (
    SELECT CASE WHEN item.type = 'object' THEN item.value END AS doc
    FROM guild_data CROSS JOIN JSON_EACH(guild_data.roles) AS item LIMIT 513
)
SELECT owner, JSON_ARRAY_LENGTH(membership.roles) + 1 AS count, NULL AS id, NULL AS permissions
FROM membership CROSS JOIN guild_data
UNION ALL SELECT NULL, NULL, assigned.id,
    CASE WHEN JSON_TYPE(role_data.doc, '$.permissions') IN ('text', 'integer')
        THEN CAST(JSON_EXTRACT(role_data.doc, '$.permissions') AS TEXT) END
FROM assigned JOIN role_data ON CAST(JSON_EXTRACT(role_data.doc, '$.id') AS TEXT) = assigned.id
WHERE EXISTS (SELECT 1 FROM membership) AND (SELECT COUNT(*) FROM role_data) < 513
LIMIT ${maxRoles + 3}`;

async function canReadAudit(stores: MessageLogStores, scope: MessageLogScope) {
    const args = logScopeArgs(scope);
    if (!args) return false;
    try {
        const rows = await stores.sql<PermissionRow>(auditPermissionSql, ...args,
            scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId));
        const [membership, ...roles] = rows;
        if (!isSnowflake(membership?.owner) || membership.id !== null) return false;
        if (membership.owner === scope.accountId) return true;
        if (membership.count !== roles.length || !roles.length || roles.length > maxRoles + 1) return false;
        const seen = new Set<string>();
        let bits = 0n;
        for (const { id, permissions } of roles) {
            if (!isSnowflake(id) || seen.has(id) || typeof permissions !== "string" || !permissionDecimal.test(permissions)) return false;
            seen.add(id);
            bits |= BigInt(permissions);
        }
        return seen.has(scope.guildId) && (bits & moderationBits) !== 0n;
    } catch { return false; }
}

function auditTimeout(changes: unknown, at: number) {
    if (!Array.isArray(changes) || changes.length > maxChanges) return;
    const matches = changes.filter(change => change?.key === "communication_disabled_until");
    if (matches.length !== 1) return;
    const [change] = matches;
    const hasOld = Object.hasOwn(change, "old_value");
    const hasNew = Object.hasOwn(change, "new_value");
    if (!hasOld && !hasNew) return;
    const previous = decodeEventLogsTimeout(hasOld ? change.old_value : null);
    const until = decodeEventLogsTimeout(hasNew ? change.new_value : null);
    if (previous === undefined || until === undefined || (until !== null && until - at > maxTimeoutDuration)
        || (previous !== null && previous - at > maxTimeoutDuration)) return;
    const event = classifyEventLogsTimeout(previous, { until, at });
    if (event) return { title: eventLogsTimeoutLabels[event.kind], deadline: event.until ?? undefined };
}

function detail(entry: Entry) {
    const deadline = entry.deadline === undefined ? undefined : "Échéance enregistrée " + new Date(entry.deadline).toISOString();
    return [entry.name, deadline].filter(Boolean).join(" · ") || undefined;
}

function parse(response: Response, action: Action, accountId: string, now: number): Entry[] | undefined {
    if (response.status !== 200 || !response.ok) return;
    const body = response.text();
    if (typeof body !== "string" || body.length > maxResponse) return;
    const data = JSON.parse(body);
    if (!Array.isArray(data?.audit_log_entries) || data.audit_log_entries.length > requestLimit
        || !Array.isArray(data.users) || data.users.length > requestLimit * 2) return;
    const ids = new Set<string>();
    const entries: { entry: Entry; targetId: string; }[] = [];
    for (const row of data.audit_log_entries) {
        if (row?.action_type !== action || !isSnowflake(row.id) || ids.has(row.id)) return;
        const at = Number(BigInt(row.id) >> 22n) + discordEpoch;
        if (at > now + 5_000 || at < now - maxAge) return;
        ids.add(row.id);
        if (action === memberUpdate) {
            if (!isSnowflake(row.target_id) || row.target_id === accountId) continue;
            const timeout = auditTimeout(row.changes, at);
            if (timeout) entries.push({ entry: { id: row.id, at, ...timeout }, targetId: row.target_id });
        } else {
            if (!isSnowflake(row.target_id)) return;
            entries.push({ entry: { id: row.id, at, title: actions[action] }, targetId: row.target_id });
        }
    }
    const targets = new Set(entries.map(({ targetId }) => targetId));
    const names = new Map<string, string | undefined>();
    for (const row of data.users) {
        if (!targets.has(row?.id)) continue;
        if (names.has(row.id)) return;
        names.set(row.id, safeProfileName(row.global_name) ?? safeProfileName(row.username) ?? undefined);
    }
    return entries.map(({ entry, targetId }) => ({ ...entry, name: names.get(targetId) }));
}

export function registerEventLogsModeration(host: Host, now = Date.now) {
    const { ui, stores, discord } = host;
    if (typeof stores?.sql !== "function" || typeof discord?.getForForeground !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function" || typeof host.sleep !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.showSheet !== "function" || ui.supportsRevocablePageOnClose !== true) return;
    const get = discord.getForForeground.bind(discord);
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const sleep = host.sleep.bind(host);
    const cache = stores;
    let active = true;
    let account: string | null | undefined;
    let journal: Journal | undefined;
    let view: View | undefined;
    let pending: object | undefined;

    function selected(): MessageLogScope | undefined {
        if (!active) return;
        try {
            const { currentUserId, channelId, guildId } = place();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (account === undefined || account === currentUserId)) return { accountId: currentUserId, channelId, guildId };
        } catch { }
    }

    function close() {
        const opened = view?.opened;
        view = undefined;
        try { opened?.revoke(); } catch { }
    }

    function forget() {
        const previous = journal;
        journal = undefined;
        if (previous) previous.entries.length = 0;
        close();
    }

    function stop() {
        pending = undefined;
        forget();
    }

    function current(expected: Journal) {
        if (journal !== expected) return false;
        if (now() < expected.expires && sameLogScope(expected.scope, selected())) return true;
        forget();
        return false;
    }

    async function authorized(expected: Journal) {
        if (!current(expected)) return false;
        const granted = await canReadAudit(cache, expected.scope);
        if (!current(expected)) return false;
        if (!granted) forget();
        return granted;
    }

    async function watch(expected: Journal) {
        let nextCheck = now() + 5_000;
        try {
            while (current(expected)) {
                const remaining = expected.expires - now();
                await sleep(Math.min(1_000, Math.max(1, remaining)));
                if (view && now() >= nextCheck) {
                    if (!await authorized(expected)) break;
                    nextCheck = now() + 5_000;
                }
            }
        } catch { if (journal === expected) forget(); }
    }

    function render(expected: Journal, requestedPage: number) {
        if (!current(expected)) return;
        close();
        const ticket: View = view = {};
        const visible = () => view === ticket && current(expected);
        const page = Math.min(requestedPage, Math.max(0, Math.ceil(expected.entries.length / pageSize) - 1));
        const start = page * pageSize;
        const sections: Section[] = expected.entries.slice(start, start + pageSize).map(entry => ({
            type: "text", title: entry.title,
            text: [detail(entry), new Date(entry.at).toISOString()].filter(Boolean).join(" · ")
        }));
        if (!sections.length) sections.push({ type: "text", text: "Aucune action récente de ces types dans le journal d’audit." });
        const go = async (target: number) => {
            if (visible() && await authorized(expected) && visible()) render(expected, target);
        };
        const buttons: Button[] = [{ label: "Actualiser depuis Discord", onPress() { if (visible()) void load(expected.scope, visible); } }];
        if (page > 0) buttons.push({ label: "Plus récents", onPress() { void go(page - 1); } });
        if (start + pageSize < expected.entries.length) buttons.push({ label: "Plus anciens", onPress() { void go(page + 1); } });
        sections.push({ type: "buttons", buttons });
        try {
            const shown = open({ title, sections, onClose() { if (view === ticket) view = undefined; } });
            if (visible()) ticket.opened = shown;
            else shown.revoke();
        } catch { if (view === ticket) close(); }
    }

    async function load(scope: MessageLogScope, visible = () => true) {
        if (pending) return;
        const ticket = pending = {};
        const selectedNow = () => pending === ticket && visible() && sameLogScope(scope, selected());
        const verified = async () => selectedNow() && await canReadAudit(cache, scope) && selectedNow();
        const notify = (text: string) => { if (selectedNow()) ui.toast?.(text); };
        const deny = () => {
            if (!selectedNow()) return;
            ui.toast?.("Impossible de vérifier l’autorisation Voir les logs du serveur actif.");
            if (journal && sameLogScope(scope, journal.scope)) forget();
        };
        try {
            if (!await verified()) return deny();
            const choice = await confirm({
                title, text: "Lire les bannissements, débannissements, expulsions et exclusions temporaires récents du serveur actif depuis Discord ? Le résumé reste en mémoire pendant cinq minutes.",
                options: ["Lire le journal d’audit", "Annuler"]
            });
            if (choice !== 0 || !selectedNow()) return;
            const collected: Entry[] = [];
            for (const action of actionTypes) {
                if (!await verified()) return deny();
                const path = `/guilds/${scope.guildId}/audit-logs?action_type=${action}&limit=${requestLimit}`;
                const response = await get(scope.accountId, path);
                if (!selectedNow()) return;
                if (response.status === 403 || response.status === 404) return deny();
                const entries = parse(response, action, scope.accountId, now());
                if (!entries) return notify("Impossible de lire le journal d’audit dans Discord.");
                collected.push(...entries);
            }
            if (!await verified()) return deny();
            if (new Set(collected.map(entry => entry.id)).size !== collected.length) return;
            forget();
            const expected = journal = { scope, expires: now() + lifetime, entries: collected.sort((left, right) => right.at - left.at) };
            render(expected, 0);
            void watch(expected);
        } catch { notify("Impossible de lire le journal d’audit dans Discord."); }
        finally { if (pending === ticket) pending = undefined; }
    }

    function browse() {
        const scope = selected();
        if (!scope) return ui.toast?.("Affiche un salon textuel du serveur avant d’ouvrir le journal de modération.");
        const existing = journal;
        if (existing && current(existing)) {
            void authorized(existing).then(allowed => { if (allowed) render(existing, 0); });
        } else void load(scope);
    }

    const timeline: EventTimelineSource = async accountId => {
        const expected = journal;
        if (!expected || expected.scope.accountId !== accountId || !current(expected)) return;
        return makeEventTimelineSnapshot("moderation", [...expected.entries],
            entry => ({ at: entry.at, title: entry.title, detail: detail(entry) }),
            () => current(expected), entry => expected.entries.includes(entry),
            async entries => await authorized(expected) ? entries : undefined);
    };

    host.settings.define({ eventLogsModerationOpen: { type: "button", title, onPress: browse } });
    host.onAccountSwitch(next => { account = isSnowflake(next) ? next : null; stop(); });
    host.onUnload(() => { active = false; stop(); });
    return { title, description: "Affiche les expulsions, bannissements, débannissements et exclusions temporaires confirmés du serveur actif.",
        timeline, buttons: [{ label: title, onPress: browse }] };
}
