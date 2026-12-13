/* Midnightcord port of the EventLogs server membership journal. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { encodeSunbirdText } from "./cloud-crypto.mts";
import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import {
    logCacheDocument, logCacheKey, logScopeArgs, messageLogCacheRetryMs, sameLogScope,
    verifiedLogChannel, verifyMessageLogScope, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type MemberEvent = { guild_id?: unknown; user?: { id?: unknown; username?: unknown; global_name?: unknown; }; joined_at?: unknown; };
type Kind = "joined" | "left";
type Member = { id: string; label: string; at: number; } & ({ kind: "joined"; joinedAt: number; } | { kind: "left"; });
type Filter = "all" | Kind;
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(value: string): void; };
type Page = { revoke(): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Journal = {
    scope: MessageLogScope; started: number; entries: Member[]; pending: Map<string, Member>; filter: Filter;
};

interface Host {
    settings: { define(schema: {
        eventLogsMembersEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsMembersOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly eventLogsMembersEnabled: boolean; }; };
    gateway?: { guildMemberAdd?: unknown; guildMemberRemove?: unknown; };
    hook?(signal: unknown, hooks: { after(payload: MemberEvent, ok: boolean): void; }): void;
    stores?: MessageLogStores;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(text: string): void;
    };
}

const title = "Journal des arrivées et départs";
const lifetime = 30 * 60_000;
const pageSize = 6;
const maxEntries = 48;
const maxPending = 8;
const maxQueryLength = 128;
const maxExportBytes = 32 * 1024;
const exportTitle = "Exporter les arrivées et départs";
const labels = { all: "Tous", joined: "Arrivées", left: "Départs et retraits" } as const;
const eventLabels = { joined: "Arrivée confirmée", left: "Départ ou retrait" } as const;
const filters = ["all", "joined", "left"] as const;
const unsafeQuery = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})(?![\s\S])/;
const checkMember = verifiedLogChannel + `, subject AS (
    SELECT ${logCacheDocument} AS doc FROM members WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
)
SELECT (SELECT COUNT(*) FROM subject) AS count,
    (SELECT CASE WHEN JSON_TYPE(doc, '$.joined_at') = 'text'
                AND LENGTH(JSON_EXTRACT(doc, '$.joined_at')) <= 35
            THEN JSON_EXTRACT(doc, '$.joined_at') END
     FROM subject
     WHERE (JSON_EXTRACT(doc, '$.user_id') = ?6 OR JSON_EXTRACT(doc, '$.user.id') = ?6)
         AND COALESCE(JSON_EXTRACT(doc, '$.user_id'), ?6) = ?6
         AND COALESCE(JSON_EXTRACT(doc, '$.user.id'), ?6) = ?6
         AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4
     LIMIT 1) AS joinedAt
FROM scope LIMIT 1`;

function joinTime(value: unknown) {
    if (typeof value !== "string" || value.length > 35 || !isoTimestamp.test(value)) return;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
}

function searchKey(value: string) {
    return value.normalize("NFKC").toLowerCase();
}

export function registerEventLogsMembers(host: Host, now = Date.now) {
    const { gateway, stores, ui } = host;
    if (gateway?.guildMemberAdd == null || gateway.guildMemberRemove == null || typeof host.hook !== "function"
        || typeof stores?.sql !== "function" || typeof ui.currentPlace !== "function" || typeof ui.showSheet !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.openRevocablePage !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.sleep !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const ask = ui.showSheet.bind(ui);
    const offer = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const sleep = host.sleep.bind(host);
    const cache = stores;
    let active = true;
    let account: string | null | undefined;
    let journal: Journal | undefined;
    let consent: object | undefined;
    let view: { page?: Page; filtering?: boolean; } | undefined;
    let exportInFlight = false;
    try {
        host.hook(gateway.guildMemberAdd, { after(payload, ok) { observe("joined", payload, ok); } });
        host.hook(gateway.guildMemberRemove, { after(payload, ok) { observe("left", payload, ok); } });
    } catch { return; }

    const settings = host.settings.define({
        eventLogsMembersEnabled: { type: "switch", title: "Autoriser un journal local des arrivées et départs", default: false, onChange: stop },
        eventLogsMembersOpen: { type: "button", title, onPress: browse }
    });

    function selected(): MessageLogScope | undefined {
        if (!active || settings.eventLogsMembersEnabled !== true) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = getPlace();
            if (isSnowflake(accountId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (account === undefined || account === accountId)) return { accountId, channelId, guildId };
        } catch { }
    }

    function close() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function stop() {
        consent = undefined;
        const previous = journal;
        journal = undefined;
        previous?.pending.clear();
        if (previous) previous.entries.length = 0;
        close();
    }

    function current(expected: Journal) {
        if (expected !== journal) return false;
        const time = now();
        if (time >= expected.started && time - expected.started < lifetime && sameLogScope(expected.scope, selected())) return true;
        stop();
        return false;
    }

    async function watch(expected: Journal) {
        try {
            while (current(expected)) await sleep(Math.min(1_000, Math.max(1, expected.started + lifetime - now())));
        } catch { if (journal === expected) stop(); }
    }

    async function exportEntries(expected: Journal, entries: readonly Member[], stillShown: () => boolean) {
        if (!offer || exportInFlight || !entries.length || !stillShown()) return;
        const notify = (message: string) => { if (stillShown()) ui.toast?.(message); };
        async function verified() {
            if (!stillShown()) return false;
            const allowed = await verifyMessageLogScope(cache, expected.scope);
            if (!stillShown()) return false;
            if (!allowed) {
                stop();
                return false;
            }
            return entries.every(entry => expected.entries.includes(entry));
        }
        exportInFlight = true;
        let bytes: Uint8Array | undefined;
        try {
            if (!await verified()) return notify("Les événements ont changé. Actualise le journal avant de l’exporter.");
            const choice = await ask({
                title: exportTitle,
                text: "Enregistrer dans un fichier texte local les heures, les événements et les noms affichés pour cette sélection ?",
                options: ["Continuer vers l’enregistrement", "Annuler"]
            });
            if (choice !== 0 || !await verified()) return;
            const lines = entries.map(({ at, kind, label }) => new Date(at).toISOString() + "\t" + eventLabels[kind] + "\t" + label);
            bytes = encodeSunbirdText(lines.join("\r\n") + "\r\n", maxExportBytes);
            if (!bytes) return notify("Impossible de préparer le journal à exporter.");
            const date = new Date(now()).toISOString().slice(0, 10);
            const pending = offer({ filename: `midnightcord_arrivees_departs_${date}.txt`, data: bytes });
            // Sunbird copies the text before opening the native save dialog.
            bytes.fill(0);
            bytes = undefined;
            const result = await pending;
            if (result === "saved") notify("Journal des arrivées et départs exporté.");
            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
            else if (result !== "cancelled") notify("Impossible d’enregistrer le journal avec le sélecteur Sunbird.");
        } catch { notify("Impossible d’exporter le journal des arrivées et départs."); }
        finally {
            bytes?.fill(0);
            exportInFlight = false;
        }
    }

    function show(expected: Journal, requestedPage = 0, query = "") {
        if (!current(expected)) return;
        close();
        const ticket: NonNullable<typeof view> = {};
        view = ticket;
        const stillShown = () => view === ticket && current(expected);
        const search = searchKey(query);
        const entries = expected.entries.filter(member => (expected.filter === "all" || member.kind === expected.filter)
            && (!search || searchKey(member.label).includes(search) || searchKey(eventLabels[member.kind]).includes(search)));
        const last = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
        const page = Math.min(requestedPage, last);
        const start = page * pageSize;
        const sections: Section[] = entries.slice(start, start + pageSize).map(entry => ({
            type: "text",
            title: eventLabels[entry.kind],
            text: entry.label + "\n" + new Date(entry.at).toISOString()
        }));
        if (!sections.length) sections.push({ type: "text", text: query
            ? "Aucun événement ne correspond à la recherche." : "Aucun événement confirmé pour ce filtre." });
        if (ui.supportsRevocablePageInput === true) sections.push({
            type: "input", label: "Rechercher par membre ou événement", initial: query, maxLength: maxQueryLength,
            onSubmit(value) {
                if (!stillShown()) return;
                if (typeof value !== "string" || value.length > maxQueryLength || unsafeQuery.test(value)) {
                    return ui.toast?.("Saisis une recherche sur une seule ligne.");
                }
                show(expected, 0, value.trim());
            }
        });
        const go = (page: number) => { if (stillShown()) show(expected, page, query); };
        async function filter() {
            if (!stillShown() || ticket.filtering || exportInFlight) return;
            ticket.filtering = true;
            try {
                const index = await ask({ title: "Filtrer le journal", text: "Choisis les événements à afficher.",
                    options: filters.map(key => labels[key]) });
                if (!stillShown() || !Number.isInteger(index) || index < 0 || index >= filters.length) return;
                expected.filter = filters[index];
                show(expected, 0, query);
            } catch { }
            finally { ticket.filtering = false; }
        }
        const actions: Button[] = [
            { label: "Actualiser", onPress() { go(page); } },
            { label: "Filtrer · " + labels[expected.filter], onPress() { void filter(); } }
        ];
        if (page > 0) actions.push({ label: "Plus récents", onPress() { go(page - 1); } });
        if (page < last) actions.push({ label: "Plus anciens", onPress() { go(page + 1); } });
        if (query) actions.push({ label: "Effacer la recherche", onPress() { if (stillShown()) show(expected); } });
        if (offer && entries.length) actions.push({
            label: exportTitle, onPress() { if (!ticket.filtering) void exportEntries(expected, entries, stillShown); }
        });
        actions.push({ label: "Arrêter et effacer", onPress() { if (stillShown()) stop(); } });
        sections.push({ type: "buttons", buttons: actions });
        try {
            const shown = open({ title, sections, onClose() { if (view === ticket) view = undefined; } });
            if (stillShown()) ticket.page = shown;
            else shown.revoke();
        } catch { if (view === ticket) view = undefined; }
    }

    async function start(scope: MessageLogScope) {
        if (journal && current(journal)) return show(journal);
        if (consent) return;
        const ticket = consent = {};
        const stillSelected = () => consent === ticket && sameLogScope(scope, selected());
        try {
            if (!await verifyMessageLogScope(cache, scope) || !stillSelected()) return;
            const choice = await ask({
                title, text: "Suivre pendant 30 minutes les arrivées et départs de ce serveur ? Le journal reste en mémoire et s’efface si tu quittes le salon ou changes de compte.",
                options: ["Démarrer pour ce salon", "Annuler"]
            });
            if (choice !== 0 || !stillSelected() || !await verifyMessageLogScope(cache, scope) || !stillSelected()) return;
            const started = now();
            if (!Number.isFinite(started)) return;
            const next: Journal = { scope, started, entries: [], pending: new Map(), filter: "all" };
            journal = next;
            show(next);
            void watch(next);
        } catch { }
        finally { if (consent === ticket) consent = undefined; }
    }

    function browse() {
        const scope = selected();
        if (scope) void start(scope);
        else ui.toast?.("Active ce journal puis ouvre un salon textuel du serveur concerné.");
    }

    async function verify(expected: Journal, event: Member) {
        const args = logScopeArgs(expected.scope);
        if (!args) return;
        const valid = () => current(expected) && expected.pending.get(event.id) === event;
        try {
            for (let attempt = 0; attempt < 2 && valid(); attempt++) {
                if (attempt) await sleep(messageLogCacheRetryMs);
                if (!valid()) return;
                const rows = await cache.sql<{ count: unknown; joinedAt: unknown; }>(
                    checkMember, ...args, logCacheKey(expected.scope.guildId, event.id), event.id);
                if (!valid()) return;
                if (rows.length === 0) { stop(); return; }
                if (rows.length !== 1) return;
                const { count, joinedAt } = rows[0];
                const verified = event.kind === "joined" ? count === 1 && joinTime(joinedAt) === event.joinedAt : count === 0;
                if (!verified) continue;
                const previous = expected.entries.find(entry => entry.id === event.id);
                if (previous?.kind === event.kind) return;
                const next = expected.entries.findIndex(entry => entry.at <= event.at);
                expected.entries.splice(next < 0 ? expected.entries.length : next, 0, event);
                expected.entries.length = Math.min(expected.entries.length, maxEntries);
                return;
            }
        } catch { }
        finally { if (expected.pending.get(event.id) === event) expected.pending.delete(event.id); }
    }

    function observe(kind: Kind, payload: MemberEvent, ok: boolean) {
        const expected = journal;
        if (ok !== true || !expected || !current(expected) || payload?.guild_id !== expected.scope.guildId) return;
        const id = payload.user?.id;
        if (!isSnowflake(id)) return;
        if (id === expected.scope.accountId) {
            if (kind === "left") stop();
            return;
        }
        const previous = expected.pending.get(id);
        if (previous?.kind === kind || (!previous && expected.pending.size >= maxPending)) return;
        const at = now();
        const label = safeProfileName(payload.user?.global_name) || safeProfileName(payload.user?.username) || "Membre " + id;
        const base = { id, label, at };
        let event: Member;
        if (kind === "joined") {
            const joinedAt = joinTime(payload.joined_at);
            if (joinedAt === undefined || joinedAt < expected.started || joinedAt > at + 5_000) return;
            event = { ...base, kind, joinedAt };
        } else event = { ...base, kind };
        expected.pending.set(id, event);
        void verify(expected, event);
    }

    const timeline: EventTimelineSource = async accountId => {
        const expected = journal;
        if (!expected || expected.scope.accountId !== accountId || !current(expected)) return;
        return makeEventTimelineSnapshot("members", [...expected.entries],
            entry => ({ at: entry.at, title: eventLabels[entry.kind], detail: entry.label }),
            () => current(expected), entry => expected.entries.includes(entry),
            async entries => await verifyMessageLogScope(cache, expected.scope) ? entries : undefined, { guildId: expected.scope.guildId });
    };

    host.onAccountSwitch(next => { account = isSnowflake(next) ? next : null; stop(); });
    host.onUnload(() => { active = false; stop(); });
    return {
        title, description: "Vérifie les arrivées et départs dans le serveur actif et les affiche pendant une session locale.",
        timeline, buttons: [{ label: title, onPress: browse }]
    };
}
