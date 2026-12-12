/* Midnightcord port of the EventLogs temporary-exclusion log. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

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
        openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

type Timeout = number | null;
type Observation = { until: Timeout; at: number; };
type Entry = Observation & { kind: "started" | "changed" | "ended"; };
type Journal = {
    scope: MessageLogScope;
    expires: number;
    currentTimeout: Timeout | undefined;
    entries: Entry[];
    pending?: Observation;
    reading: boolean;
};

const title = "Journal de mes exclusions temporaires";
const lifetime = 30 * 60_000;
const maxEntries = 24;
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

function decodeTimeout(raw: unknown): Timeout | undefined {
    if (raw === null) return null;
    if (typeof raw !== "string" || raw.length > 35) return;
    const match = timestampPattern.exec(raw);
    if (!match) return;
    const date = new Date(match[1] + "T00:00:00.000Z");
    const result = Date.parse(raw);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[1] && Number.isFinite(result)) return result;
}

function observedChange(previous: Timeout | undefined, change: Observation): Entry | undefined {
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

const labels = {
    started: "Exclusion temporaire appliquée",
    changed: "Échéance de l’exclusion modifiée",
    ended: "Exclusion temporaire levée"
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
    const wait = host.sleep.bind(host);
    const currentStores = stores;
    let active = true;
    let knownAccount: string | null | undefined;
    let journal: Journal | undefined;
    let consent: object | undefined;
    let page: Page | undefined;
    let view: object | undefined;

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
        try { previous?.revoke(); } catch { }
    }

    function stop() {
        consent = undefined;
        const previous = journal;
        journal = undefined;
        if (previous) {
            previous.pending = undefined;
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
            if (kind === "text" && typeof deadline === "string") return decodeTimeout(deadline);
        } catch { }
    }

    function show(expected: Journal, requestedPage = 0) {
        if (!current(expected)) return;
        close();
        const generation = view = {};
        const stillShown = () => generation === view && current(expected);
        const last = Math.max(0, Math.ceil(expected.entries.length / pageSize) - 1);
        const position = Math.min(requestedPage, last);
        const offset = position * pageSize;
        const sections: Section[] = expected.entries.slice(offset, offset + pageSize).map(entry => ({
            type: "text",
            title: labels[entry.kind],
            text: utc(entry.at) + (entry.until !== null ? "\nÉchéance · " + utc(entry.until) : "")
        }));
        if (sections.length === 0) sections.push({ type: "text", text: "Aucun changement confirmé depuis l’ouverture du journal." });
        const navigate = (next: number) => { if (stillShown()) show(expected, next); };
        const actions: Button[] = [{ label: "Actualiser", onPress() { navigate(0); } }];
        if (position > 0) actions.push({ label: "Plus récents", onPress() { navigate(position - 1); } });
        if (position < last) actions.push({ label: "Plus anciens", onPress() { navigate(position + 1); } });
        actions.push({ label: "Arrêter et effacer", onPress() { if (stillShown()) stop(); } });
        sections.push({ type: "buttons", buttons: actions });
        try {
            const shown = open({ title, sections });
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
            const next: Journal = { scope, currentTimeout, expires: now() + lifetime, entries: [], reading: false };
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
                const change = expected.pending;
                if (!change) return;
                expected.pending = undefined;
                let witness = await readTimeout(expected.scope);
                if (!current(expected)) return;
                if (expected.pending) continue;
                if (witness !== change.until) {
                    await wait(messageLogCacheRetryMs);
                    if (!current(expected)) return;
                    if (expected.pending) continue;
                    witness = await readTimeout(expected.scope);
                    if (!current(expected)) return;
                    if (expected.pending) continue;
                }
                if (witness !== change.until) {
                    expected.currentTimeout = undefined;
                    continue;
                }
                const entry = observedChange(expected.currentTimeout, change);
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
        const until = decodeTimeout(payload.communication_disabled_until);
        if (until === undefined || (!expected.reading && until === expected.currentTimeout)) return;
        expected.pending = { until, at: now() };
        void drain(expected);
    }

    host.onAccountSwitch(accountId => { knownAccount = isSnowflake(accountId) ? accountId : null; stop(); });
    host.onUnload(() => { active = false; stop(); });
    return {
        title, description: "Affiche les changements confirmés de tes exclusions temporaires dans le serveur actif.",
        buttons: [{ label: title, onPress: browse }]
    };
}
