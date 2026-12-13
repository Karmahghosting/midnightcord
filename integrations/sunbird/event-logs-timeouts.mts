/* Midnightcord port of the EventLogs temporary-exclusion log. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { encodeSunbirdText } from "./cloud-crypto.mts";
import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import {
    logCacheDocument, logCacheKey, logScopeArgs, messageLogCacheRetryMs, sameLogScope,
    verifiedLogChannel, verifyMessageLogScope, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type MemberUpdate = {
    guild_id?: unknown;
    user_id?: unknown;
    user?: { id?: unknown; };
    communication_disabled_until?: unknown;
};
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";

interface Host {
    settings: { define(schema: {
        eventLogsTimeoutsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsTimeoutsOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly eventLogsTimeoutsEnabled: boolean; }; };
    gateway?: { guildMemberUpdate?: unknown; };
    hook?(signal: unknown, hooks: { after(payload: MemberUpdate, ok: boolean): void; }): void;
    stores?: MessageLogStores;
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): Place;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

type Timeout = number | null;
type Observation = { until: Timeout; at: number; };
type Entry = Observation & { kind: "started" | "changed" | "ended"; };
type Filter = "all" | Entry["kind"];
type Journal = {
    scope: MessageLogScope;
    expires: number;
    currentTimeout: Timeout | undefined;
    entries: Entry[];
    pending: Observation[];
    reading: boolean;
    revision: number;
    filter: Filter;
};

const title = "Journal de mes exclusions temporaires";
const exportTitle = "Exporter mes exclusions temporaires";
const clearTitle = "Effacer les événements du filtre";
const lifetime = 30 * 60_000;
const maxEntries = 24;
const maxPending = 8;
const pageSize = 6;
const timestampPattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/;

const exactTimeoutSql = verifiedLogChannel + `, member AS (
    SELECT ${logCacheDocument} AS doc FROM members WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
)
SELECT JSON_TYPE(doc, '$.communication_disabled_until') AS kind,
    CASE WHEN JSON_TYPE(doc, '$.communication_disabled_until') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(doc, '$.communication_disabled_until') AS BLOB)) <= 35
        THEN JSON_EXTRACT(doc, '$.communication_disabled_until') END AS deadline
FROM member
WHERE JSON_TYPE(doc) = 'object'
    AND (JSON_EXTRACT(doc, '$.user_id') = ?1 OR JSON_EXTRACT(doc, '$.user.id') = ?1)
    AND COALESCE(JSON_EXTRACT(doc, '$.user_id'), ?1) = ?1
    AND COALESCE(JSON_EXTRACT(doc, '$.user.id'), ?1) = ?1
    AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
LIMIT 1`;

export function decodeEventLogsTimeout(raw: unknown): Timeout | undefined {
    if (raw === null) return null;
    if (typeof raw !== "string" || raw.length > 35) return;
    const match = timestampPattern.exec(raw);
    if (!match) return;
    const date = new Date(match[1] + "T00:00:00.000Z");
    const result = Date.parse(raw);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[1] && Number.isFinite(result)) return result;
}

export function classifyEventLogsTimeout(previous: Timeout | undefined, change: Observation): Entry | undefined {
    if (previous === undefined || previous === change.until) return;
    const wasRestricted = previous !== null && previous > change.at;
    if (change.until !== null && change.until > change.at) {
        return { ...change, kind: wasRestricted ? "changed" : "started" };
    }
    if (change.until === null && wasRestricted) return { ...change, kind: "ended" };
}

function utc(time: number) {
    return new Date(time).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

export const eventLogsTimeoutLabels = {
    started: "Exclusion temporaire appliquée",
    changed: "Échéance de l’exclusion modifiée",
    ended: "Exclusion temporaire levée"
};
const filters = ["all", "started", "changed", "ended"] as const;
const filterLabels = {
    all: "Toutes", started: "Exclusions appliquées", changed: "Échéances modifiées", ended: "Exclusions levées"
};

export function registerEventLogsTimeouts(host: Host, now = Date.now) {
    const { ui, gateway, stores } = host;
    if (gateway?.guildMemberUpdate == null || typeof host.hook !== "function" || typeof stores?.sql !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.showSheet !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const offer = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const wait = host.sleep.bind(host);
    const currentStores = stores;
    let active = true;
    let knownAccount: string | null | undefined;
    let journal: Journal | undefined;
    let consent: object | undefined;
    let page: Page | undefined;
    let view: object | undefined;
    let exportInFlight = false;
    let viewDialog: object | undefined;

    try { host.hook(gateway.guildMemberUpdate, { after: observe }); }
    catch { return; }
    const settings = host.settings.define({
        eventLogsTimeoutsEnabled: {
            type: "switch", title: "Autoriser un journal local de mes exclusions temporaires", default: false, onChange: stop
        },
        eventLogsTimeoutsOpen: { type: "button", title, onPress: browse }
    });

    function selected(): MessageLogScope | undefined {
        if (!active || settings.eventLogsTimeoutsEnabled !== true) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = getPlace();
            if (isSnowflake(accountId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (knownAccount === undefined || knownAccount === accountId)) return { accountId, channelId, guildId };
        } catch { }
    }

    function close() {
        const previous = page;
        page = undefined;
        view = undefined;
        viewDialog = undefined;
        try { previous?.revoke(); } catch { }
    }

    function stop() {
        consent = undefined;
        const previous = journal;
        journal = undefined;
        if (previous) {
            previous.pending.length = 0;
            previous.entries.length = 0;
        }
        close();
    }

    function current(expected: Journal) {
        if (journal !== expected) return false;
        if (now() >= expected.expires || !sameLogScope(expected.scope, selected())) {
            stop();
            return false;
        }
        return true;
    }

    async function readTimeout(scope: MessageLogScope) {
        const args = logScopeArgs(scope);
        if (!args) return;
        try {
            const rows = await currentStores.sql<{ kind: unknown; deadline: unknown; }>(
                exactTimeoutSql, ...args, logCacheKey(scope.guildId, scope.accountId));
            if (rows.length !== 1) return;
            const { kind, deadline } = rows[0];
            if ((kind === null || kind === "null") && deadline === null) return null;
            if (kind === "text" && typeof deadline === "string") return decodeEventLogsTimeout(deadline);
        } catch { }
    }

    async function exportTimeouts(expected: Journal, entries: readonly Entry[], stillShown: () => boolean) {
        if (!offer || exportInFlight || viewDialog || !entries.length || !stillShown()) return;
        const verified = async () => stillShown() && await verifyMessageLogScope(currentStores, expected.scope) && stillShown();
        const notify = (message: string) => { if (stillShown()) ui.toast?.(message); };
        exportInFlight = true;
        let bytes: Uint8Array | undefined;
        try {
            if (!await verified()) return notify("Ce salon n’est plus disponible pour l’export.");
            const choice = await confirm({
                title: exportTitle,
                text: expected.filter === "all" ? "Enregistrer les heures, les types et les échéances déjà consignés dans un fichier texte local ?"
                    : "Enregistrer les heures, les types et les échéances du filtre affiché dans un fichier texte local ?",
                options: ["Continuer vers l’enregistrement", "Annuler"]
            });
            if (choice !== 0 || !await verified()) return;
            const lines = entries.map(({ at, kind, until }) =>
                new Date(at).toISOString() + "\t" + eventLogsTimeoutLabels[kind] + (until === null ? "" : "\tÉchéance " + new Date(until).toISOString()));
            bytes = encodeSunbirdText(lines.join("\r\n") + "\r\n", 4_096);
            if (!bytes) return notify("Impossible de préparer le journal à exporter.");
            const date = new Date(now()).toISOString().slice(0, 10);
            const pending = offer({ filename: `midnightcord_exclusions_${date}.txt`, data: bytes });
            bytes.fill(0);
            bytes = undefined;
            const result = await pending;
            if (result === "saved") notify("Journal des exclusions exporté.");
            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
            else if (result !== "cancelled") notify("Impossible d’enregistrer le journal avec le sélecteur Sunbird.");
        } catch { notify("Impossible d’exporter le journal des exclusions."); }
        finally {
            bytes?.fill(0);
            exportInFlight = false;
        }
    }

    async function filterTimeouts(expected: Journal, stillShown: () => boolean) {
        if (viewDialog || exportInFlight || !stillShown()) return;
        const ticket = viewDialog = {};
        try {
            const choice = await confirm({
                title: "Filtrer les exclusions temporaires",
                text: "Filtre actif · " + filterLabels[expected.filter],
                options: filters.map(filter => filterLabels[filter])
            });
            const selectedFilter = filters[choice];
            if (viewDialog !== ticket || !stillShown() || !selectedFilter || selectedFilter === expected.filter) return;
            expected.filter = selectedFilter;
            show(expected);
        } catch { }
        finally { if (viewDialog === ticket) viewDialog = undefined; }
    }

    async function clearFilteredTimeouts(expected: Journal, entries: readonly Entry[], stillShown: () => boolean) {
        if (viewDialog || exportInFlight || !stillShown()) return;
        const snapshot = new Set(entries.filter(entry => expected.entries.includes(entry)));
        if (!snapshot.size) return;
        const ticket = viewDialog = {};
        const permitted = () => viewDialog === ticket && stillShown();
        const verified = async () => permitted() && await verifyMessageLogScope(currentStores, expected.scope) && permitted();
        const notify = (text: string) => { if (permitted()) ui.toast?.(text); };
        try {
            if (!await verified()) return notify("Ce salon n’est plus disponible.");
            const count = snapshot.size;
            const choice = await confirm({
                title: clearTitle,
                text: `Effacer ${count === 1 ? "cet événement" : `ces ${count} événements`} du journal local ? Le suivi continue.`,
                options: ["Effacer du journal", "Annuler"]
            });
            if (choice !== 0 || !await verified()) return;
            expected.entries = expected.entries.filter(entry => !snapshot.has(entry));
            show(expected);
        } catch { notify("Impossible d’effacer les événements du filtre."); }
        finally { if (viewDialog === ticket) viewDialog = undefined; }
    }

    function show(expected: Journal, requestedPage = 0) {
        if (!current(expected)) return;
        close();
        const generation = view = {};
        const stillShown = () => generation === view && current(expected);
        const entries = expected.entries.filter(entry => expected.filter === "all" || entry.kind === expected.filter);
        const last = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
        const position = Math.min(requestedPage, last);
        const offset = position * pageSize;
        const sections: Section[] = entries.slice(offset, offset + pageSize).map(entry => ({
            type: "text",
            title: eventLogsTimeoutLabels[entry.kind],
            text: utc(entry.at) + (entry.until !== null ? "\nÉchéance · " + utc(entry.until) : "")
        }));
        if (sections.length === 0) sections.push({
            type: "text", text: expected.filter === "all" ? "Aucun changement confirmé depuis l’ouverture du journal."
                : "Aucun événement ne correspond à ce filtre."
        });
        const navigate = (next: number) => { if (stillShown()) show(expected, next); };
        const actions: Button[] = [{ label: "Actualiser", onPress() { navigate(0); } }];
        actions.push({ label: "Filtrer · " + filterLabels[expected.filter], onPress() { void filterTimeouts(expected, stillShown); } });
        if (position > 0) actions.push({ label: "Plus récents", onPress() { navigate(position - 1); } });
        if (position < last) actions.push({ label: "Plus anciens", onPress() { navigate(position + 1); } });
        if (offer && entries.length) actions.push({ label: exportTitle, onPress() { void exportTimeouts(expected, entries, stillShown); } });
        if (ui.supportsRevocablePageOnClose === true && entries.length) {
            actions.push({ label: clearTitle, onPress() { void clearFilteredTimeouts(expected, entries, stillShown); } });
        }
        actions.push({ label: "Arrêter et effacer", onPress() { if (stillShown()) stop(); } });
        sections.push({ type: "buttons", buttons: actions });
        try {
            const shown = open({
                title, sections,
                ...(ui.supportsRevocablePageOnClose === true && { onClose() {
                    if (generation === view) {
                        page = undefined;
                        view = undefined;
                        viewDialog = undefined;
                    }
                } })
            });
            if (stillShown()) page = shown;
            else shown.revoke();
        } catch { }
    }

    async function watch(expected: Journal) {
        try {
            while (current(expected)) await wait(Math.min(1_000, Math.max(1, expected.expires - now())));
        } catch { if (journal === expected) stop(); }
    }

    function browse() {
        const scope = selected();
        if (scope) void start(scope);
        else ui.toast?.("Active ce journal puis ouvre un salon textuel du serveur concerné.");
    }

    async function start(scope: MessageLogScope) {
        if (journal && current(journal)) return show(journal);
        if (consent) return;
        const ticket = consent = {};
        const stillSelected = () => consent === ticket && sameLogScope(scope, selected());
        try {
            if (!await verifyMessageLogScope(currentStores, scope) || !stillSelected()) return;
            const choice = await confirm({
                title, text: "Suivre pendant 30 minutes les exclusions temporaires de ton compte dans ce serveur ? "
                    + "Le journal reste en mémoire et s’efface si tu quittes le salon ou changes de compte.",
                options: ["Démarrer pour ce salon", "Annuler"]
            });
            if (choice !== 0 || !stillSelected()) return;
            const currentTimeout = await readTimeout(scope);
            if (!stillSelected()) return;
            if (currentTimeout === undefined) {
                ui.toast?.("Sunbird ne peut pas vérifier l’état de ton compte dans ce serveur.");
                return;
            }
            const next: Journal = { scope, currentTimeout, expires: now() + lifetime, entries: [], pending: [], reading: false, revision: 0, filter: "all" };
            journal = next;
            show(next);
            void watch(next);
        } catch { }
        finally { if (consent === ticket) consent = undefined; }
    }

    async function drain(expected: Journal) {
        if (expected.reading) return;
        expected.reading = true;
        try {
            while (current(expected)) {
                const change = expected.pending.shift();
                if (!change) return;
                if (change.until === expected.currentTimeout) continue;
                const revision = expected.revision;
                let witness = await readTimeout(expected.scope);
                if (!current(expected)) return;
                if (expected.revision !== revision) continue;
                // Keep a witnessed transition even if a newer event arrived while the SQL result was pending.
                if (witness !== change.until && expected.pending.length === 0) {
                    await wait(messageLogCacheRetryMs);
                    if (!current(expected)) return;
                    if (expected.revision !== revision) continue;
                    if (expected.pending.length === 0) witness = await readTimeout(expected.scope);
                    if (!current(expected)) return;
                    if (expected.revision !== revision) continue;
                }
                const repeatedAfterDifferentValue = expected.pending.some((next, index) => index > 0 && next.until === change.until);
                if (witness !== change.until || repeatedAfterDifferentValue) {
                    expected.currentTimeout = undefined;
                    continue;
                }
                const entry = classifyEventLogsTimeout(expected.currentTimeout, change);
                expected.currentTimeout = witness;
                if (entry) {
                    expected.entries.unshift(entry);
                    if (expected.entries.length > maxEntries) expected.entries.pop();
                }
            }
        } catch { if (current(expected)) expected.currentTimeout = undefined; }
        finally { expected.reading = false; }
    }

    function observe(payload: MemberUpdate, ok: boolean) {
        const expected = journal;
        if (ok !== true || !expected || !current(expected) || payload?.guild_id !== expected.scope.guildId
            || !Object.hasOwn(payload, "communication_disabled_until")) return;
        const { accountId } = expected.scope;
        const actor = payload.user?.id;
        const member = payload.user_id;
        if ((actor ?? member) !== accountId || (member != null && member !== accountId)) return;
        const until = decodeEventLogsTimeout(payload.communication_disabled_until);
        if (until === undefined || (!expected.reading && until === expected.currentTimeout)) return;
        if (expected.pending.at(-1)?.until === until) return;
        if (expected.pending.length >= maxPending) {
            // A burst can outpace the cache. Re-establish the baseline after dropping gaps.
            expected.currentTimeout = undefined;
            expected.pending.length = 0;
            expected.revision++;
        }
        expected.pending.push({ until, at: now() });
        void drain(expected);
    }

    const timeline: EventTimelineSource = async accountId => {
        const expected = journal;
        if (!expected || expected.scope.accountId !== accountId || !current(expected)) return;
        return makeEventTimelineSnapshot("timeouts", [...expected.entries],
            entry => ({
                at: entry.at, title: eventLogsTimeoutLabels[entry.kind],
                detail: entry.until === null ? undefined : "Jusqu’au " + utc(entry.until)
            }),
            () => current(expected), entry => expected.entries.includes(entry),
            async entries => await verifyMessageLogScope(currentStores, expected.scope) ? entries : undefined, { guildId: expected.scope.guildId });
    };

    host.onAccountSwitch(accountId => { knownAccount = isSnowflake(accountId) ? accountId : null; stop(); });
    host.onUnload(() => { active = false; stop(); });
    return {
        title, description: "Affiche les changements confirmés de tes exclusions temporaires dans le serveur actif.",
        timeline, buttons: [{ label: title, onPress: browse }]
    };
}
