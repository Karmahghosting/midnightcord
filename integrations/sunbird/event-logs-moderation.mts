/* Midnightcord port of the EventLogs server moderation entries. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { encodeSunbirdText } from "./cloud-crypto.mts";
import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import { classifyEventLogsTimeout, decodeEventLogsTimeout, eventLogsTimeoutLabels } from "./event-logs-timeouts.mts";
import {
    logCacheKey, logScopeArgs, sameLogScope, verifiedLogChannel, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import {
    cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, effectiveCachedPermissions, type CachedChannelPermissions
} from "./message-logger-library-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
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
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(text: string): void;
    };
}

const title = "Journal de modération du serveur";
const exportTitle = "Exporter le journal de modération";
const actions = { 20: "Expulsion", 22: "Bannissement", 23: "Bannissement levé" } as const;
const memberUpdate = 24;
const roleActions = { 30: "Rôle créé", 31: "Rôle modifié", 32: "Rôle supprimé" } as const;
type RoleAction = keyof typeof roleActions;
type Action = keyof typeof actions | typeof memberUpdate | RoleAction;
type Entry = { id: string; title: string; at: number; name?: string; deadline?: number; };
type AuditEntry = Entry & { role?: { id: string; exactName?: string; }; };
type Journal = { scope: MessageLogScope; expires: number; entries: Entry[]; };
type View = { opened?: Page; };
const actionTypes = [20, 22, 23, memberUpdate, 30, 31, 32] as const;
const discordEpoch = 1_420_070_400_000;
const maxAge = 45 * 24 * 60 * 60_000;
const maxTimeoutDuration = 28 * 24 * 60 * 60_000 + 5_000;
const maxChanges = 32;
const maxResponse = 128 * 1024;
const requestLimit = 10;
const lifetime = 5 * 60_000;
const pageSize = 6;
const maxExportBytes = 64 * 1024;
const moderationBits = (1n << 7n) | (1n << 3n); // VIEW_AUDIT_LOG or ADMINISTRATOR
const viewChannel = 1n << 10n;
const scopedPermissionSql = verifiedLogChannel + cachePermissionSources;
const auditPermissionSql = scopedPermissionSql + `
SELECT ${cachedChannelPermissionFields}
${cachePermissionChannel} LIMIT 1`;
const auditRoleNamesSql = scopedPermissionSql + `
SELECT CAST(JSON_EXTRACT(role_data.doc, '$.id') AS TEXT) AS id,
    CASE WHEN JSON_TYPE(role_data.doc, '$.name') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(role_data.doc, '$.name') AS BLOB)) <= 512
        THEN JSON_EXTRACT(role_data.doc, '$.name') END AS name
FROM role_data
WHERE EXISTS (SELECT 1 ${cachePermissionChannel}) AND (SELECT COUNT(*) FROM role_data) < 513
    AND CAST(JSON_EXTRACT(role_data.doc, '$.id') AS TEXT) IN (SELECT value FROM JSON_EACH(?7))
LIMIT ${2 * requestLimit + 1}`;

async function canReadAudit(stores: MessageLogStores, scope: MessageLogScope) {
    const args = logScopeArgs(scope);
    if (!args) return false;
    try {
        const rows = await stores.sql<CachedChannelPermissions>(auditPermissionSql, ...args,
            scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId));
        if (rows.length !== 1) return false;
        const [row] = rows;
        const guild = effectiveCachedPermissions(scope, { ...row, overwrites: "[]" });
        const channel = effectiveCachedPermissions(scope, row);
        return guild !== undefined && (guild & moderationBits) !== 0n && channel !== undefined && (channel & viewChannel) !== 0n;
    } catch { return false; }
}

function roleName(value: unknown) {
    const name = safeProfileName(value);
    if (name && !/[\p{Cf}]|https?:\/\/|discord\.gg\/|www\./iu.test(name)) return name;
}

async function currentRoleNames(stores: MessageLogStores, scope: MessageLogScope, entries: AuditEntry[]) {
    const names = new Map<string, string>();
    const ids = new Set(entries.flatMap(({ role }) => role ? [role.id] : []));
    const args = logScopeArgs(scope);
    if (!ids.size || !args) return names;
    try {
        const matches = await stores.sql<{ id: unknown; name: unknown; }>(auditRoleNamesSql, ...args,
            scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId), JSON.stringify([...ids]));
        const seen = new Set<string>();
        for (const { id, name } of matches) {
            if (typeof id !== "string" || !ids.has(id) || seen.has(id)) return new Map<string, string>();
            seen.add(id);
            const safe = roleName(name);
            if (safe) names.set(id, safe);
        }
    } catch { return new Map<string, string>(); }
    return names;
}

function isRoleAction(action: Action): action is RoleAction {
    return Object.hasOwn(roleActions, action);
}

function auditRole(action: RoleAction, target: string, changes: unknown): Pick<AuditEntry, "role" | "title"> {
    if (action === 32) return { title: roleActions[action] };
    const matches = Array.isArray(changes) && changes.length <= maxChanges ? changes.filter(change => change?.key === "name") : [];
    const named = matches.length === 1 ? matches[0] : undefined;
    const before = roleName(named?.old_value);
    const after = roleName(named?.new_value);
    if (action === 31 && before && after && before !== after) return { title: "Rôle renommé", role: { id: target, exactName: after } };
    // A name introduced or changed in an audit record is shown only when its current on-server role confirms it.
    if (matches.length) return { title: roleActions[action], ...(after && { role: { id: target, exactName: after } }) };
    return { title: roleActions[action], ...(action === 31 && { role: { id: target } }) };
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

function parse(response: Response, action: Action, accountId: string, now: number): AuditEntry[] | undefined {
    if (response.status !== 200 || !response.ok) return;
    const body = response.text();
    if (typeof body !== "string" || body.length > maxResponse) return;
    const data = JSON.parse(body);
    if (!Array.isArray(data?.audit_log_entries) || data.audit_log_entries.length > requestLimit
        || !Array.isArray(data.users) || data.users.length > requestLimit * 2) return;
    const ids = new Set<string>();
    const entries: AuditEntry[] = [];
    const memberTargets = new Map<string, string>();
    for (const row of data.audit_log_entries) {
        if (row?.action_type !== action || !isSnowflake(row.id) || ids.has(row.id)) return;
        const at = Number(BigInt(row.id) >> 22n) + discordEpoch;
        if (at > now + 5_000 || at < now - maxAge) return;
        ids.add(row.id);
        if (action === memberUpdate) {
            if (!isSnowflake(row.target_id) || row.target_id === accountId) continue;
            const timeout = auditTimeout(row.changes, at);
            if (!timeout) continue;
            entries.push({ id: row.id, at, ...timeout });
        } else {
            if (!isSnowflake(row.target_id)) return;
            if (isRoleAction(action)) {
                entries.push({ id: row.id, at, ...auditRole(action, row.target_id, row.changes) });
                continue;
            }
            entries.push({ id: row.id, at, title: actions[action] });
        }
        memberTargets.set(row.id, row.target_id);
    }
    const targets = new Set(memberTargets.values());
    const names = new Map<string, string | undefined>();
    for (const row of data.users) {
        if (!targets.has(row?.id)) continue;
        if (names.has(row.id)) return;
        names.set(row.id, safeProfileName(row.global_name) ?? safeProfileName(row.username) ?? undefined);
    }
    return entries.map(entry => ({ ...entry, name: names.get(memberTargets.get(entry.id) ?? "") }));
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
    const offer = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const sleep = host.sleep.bind(host);
    const cache = stores;
    let active = true;
    let account: string | null | undefined;
    let journal: Journal | undefined;
    let view: View | undefined;
    let pending: object | undefined;
    let exportInFlight = false;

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

    async function exportSummary(expected: Journal, visible: () => boolean) {
        if (!offer || exportInFlight || pending || !expected.entries.length || !visible()) return;
        const verified = async () => visible() && await authorized(expected) && visible();
        exportInFlight = true;
        let bytes: Uint8Array | undefined;
        try {
            if (!await verified()) return;
            const choice = await confirm({
                title: exportTitle,
                text: "Ce fichier texte reprend les heures, les types, les noms et les échéances affichés sur toutes les pages du journal.",
                options: ["Continuer vers l’enregistrement", "Annuler"]
            });
            if (choice !== 0 || !await verified()) return;
            const lines = expected.entries.map(entry =>
                [new Date(entry.at).toISOString(), entry.title, detail(entry)].filter(Boolean).join("\t"));
            bytes = encodeSunbirdText(lines.join("\r\n") + "\r\n", maxExportBytes);
            if (!bytes) return ui.toast?.("Impossible de préparer le journal à exporter.");
            const date = new Date(now()).toISOString().slice(0, 10);
            if (!visible()) return;
            const saving = offer({ filename: `midnightcord_moderation_${date}.txt`, data: bytes });
            // Sunbird copies the text before opening the native save dialog.
            bytes.fill(0);
            bytes = undefined;
            const result = await saving;
            if (result === "cancelled" || !await verified()) return;
            if (result === "saved") ui.toast?.("Journal de modération exporté.");
            else if (result === "exists") ui.toast?.("Ce fichier existe déjà. Choisis un autre nom.");
            else ui.toast?.("Impossible d’enregistrer le journal avec le sélecteur Sunbird.");
        } catch { if (visible()) ui.toast?.("Impossible d’exporter le journal de modération."); }
        finally {
            bytes?.fill(0);
            exportInFlight = false;
        }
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
        const buttons: Button[] = [{ label: "Actualiser depuis Discord", onPress() {
            if (visible() && !exportInFlight) void load(expected.scope, visible);
        } }];
        if (page > 0) buttons.push({ label: "Plus récents", onPress() { void go(page - 1); } });
        if (start + pageSize < expected.entries.length) buttons.push({ label: "Plus anciens", onPress() { void go(page + 1); } });
        if (offer && expected.entries.length) buttons.push({ label: exportTitle, onPress() { void exportSummary(expected, visible); } });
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
                title, text: "Lire les bannissements, débannissements, expulsions, exclusions temporaires et changements de rôles récents du serveur actif depuis Discord ? Le résumé reste en mémoire pendant cinq minutes.",
                options: ["Lire le journal d’audit", "Annuler"]
            });
            if (choice !== 0 || !selectedNow()) return;
            if (!await verified()) return deny();
            const collected: AuditEntry[] = [];
            for (const action of actionTypes) {
                const path = `/guilds/${scope.guildId}/audit-logs?action_type=${action}&limit=${requestLimit}`;
                const response = await get(scope.accountId, path);
                if (!selectedNow()) return;
                if (response.status === 403 || response.status === 404 || !await verified()) return deny();
                const entries = parse(response, action, scope.accountId, now());
                if (!entries) return notify("Impossible de lire le journal d’audit dans Discord.");
                collected.push(...entries);
            }
            if (new Set(collected.map(entry => entry.id)).size !== collected.length) return;
            const roles = await currentRoleNames(cache, scope, collected);
            if (!await verified()) return deny();
            const entries = collected.map(({ role, ...entry }) => {
                if (!role) return entry;
                const name = roles.get(role.id);
                if (name && (role.exactName === undefined || name === role.exactName)) entry.name = name;
                return entry;
            });
            forget();
            const expected = journal = { scope, expires: now() + lifetime, entries: entries.sort((left, right) => right.at - left.at) };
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
            async entries => await authorized(expected) ? entries : undefined, { guildId: expected.scope.guildId });
    };

    host.settings.define({ eventLogsModerationOpen: { type: "button", title, onPress: browse } });
    host.onAccountSwitch(next => { account = isSnowflake(next) ? next : null; stop(); });
    host.onUnload(() => { active = false; stop(); });
    return { title, description: "Affiche les expulsions, bannissements, débannissements, exclusions temporaires et changements de rôles confirmés du serveur actif.",
        timeline, buttons: [{ label: title, onPress: browse }] };
}
