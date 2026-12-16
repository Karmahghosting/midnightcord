/* Midnightcord port of the EventLogs server membership journal. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { encodeSunbirdText } from "./cloud-crypto.mts";
import {
    archiveMemberEvent, memberHistoryKey, memberHistoryLifetimeMs, membersPerHistory, memberStampKey, readMemberHistory,
    writeMemberHistory, type MemberEventStamp, type MemberHistory, type MemberHistoryStorage
} from "./event-logs-members-archive.mts";
import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import {
    logCacheDocument, logCacheKey, logScopeArgs, messageLogCacheRetryMs, sameLogScope,
    verifiedLogChannel, verifyMessageLogScope, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import {
    cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, effectiveCachedPermissions, type CachedChannelPermissions
} from "./message-logger-library-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type MemberEvent = { guild_id?: unknown; user?: { id?: unknown; username?: unknown; global_name?: unknown; }; joined_at?: unknown; };
type Kind = "joined" | "left";
type Member = MemberEventStamp & { label: string; };
type Filter = "all" | Kind;
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(value: string): void; };
type Page = { revoke(): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type PageEntries = { scope: MessageLogScope; started: number; entries: Member[]; filter: Filter; };
type Journal = PageEntries & { kind: "live"; pending: Map<string, Member>; archive?: MemberHistory; };
type SavedJournal = PageEntries & { kind: "saved"; original: string; };
type OpenJournal = Journal | SavedJournal;
type Action = { type: "button"; title: string; onPress(): void; };

interface Host {
    settings: { define(schema: {
        eventLogsMembersEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsMembersOpen: Action;
        eventLogsMembersRemember?: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsMembersOpenSaved?: Action;
        eventLogsMembersDeleteSaved?: Action;
    }): { readonly eventLogsMembersEnabled: boolean; readonly eventLogsMembersRemember?: boolean; }; };
    storage?: MemberHistoryStorage;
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
        copy?(text: string): void;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(text: string): void;
    };
}

const title = "Journal des arrivées et départs";
const savedTitle = "Historique enregistré des arrivées et départs";
const deleteTitle = "Effacer l’historique des arrivées et départs de ce serveur";
const clearFilterTitle = "Effacer les événements du filtre";
const lifetime = 30 * 60_000;
const pageSize = 6;
const maxPending = 8;
const maxQueryLength = 128;
const maxExportBytes = 32 * 1024;
const copyTitle = "Copier l’identifiant d’un membre";
const exportTitle = "Exporter les arrivées et départs";
const labels = { all: "Tous", joined: "Arrivées", left: "Départs et retraits" } as const;
const eventLabels = { joined: "Arrivée confirmée", left: "Départ ou retrait" } as const;
const filters = ["all", "joined", "left"] as const;
const unsafeQuery = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})(?![\s\S])/;
const memberHistoryAccess = verifiedLogChannel + cachePermissionSources + `
SELECT ${cachedChannelPermissionFields} ${cachePermissionChannel} LIMIT 1`;
const viewChannel = 1n << 10n;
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
    const copy = typeof ui.copy === "function" ? ui.copy.bind(ui) : undefined;
    const offer = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const sleep = host.sleep.bind(host);
    const cache = stores;
    const storage = host.storage;
    const savedStorage = typeof storage?.get === "function" && typeof storage.set === "function" && typeof storage.delete === "function"
        ? storage : undefined;
    let active = true;
    let account: string | null | undefined;
    let journal: Journal | undefined;
    let history: SavedJournal | undefined;
    let consent: object | undefined;
    let archiveRequest: object | undefined;
    let view: { expected: OpenJournal; page?: Page; filtering?: boolean; } | undefined;
    let copyInFlight = false;
    let exportInFlight = false;
    try {
        host.hook(gateway.guildMemberAdd, { after(payload, ok) { observe("joined", payload, ok); } });
        host.hook(gateway.guildMemberRemove, { after(payload, ok) { observe("left", payload, ok); } });
    } catch { return; }

    const settings = host.settings.define({
        eventLogsMembersEnabled: { type: "switch", title: "Autoriser un journal local des arrivées et départs", default: false, onChange: stop },
        eventLogsMembersOpen: { type: "button", title, onPress: browse },
        ...(savedStorage && {
            eventLogsMembersRemember: {
                type: "switch", title: "Conserver les nouveaux événements du journal pendant 24 h", default: false,
                onChange() {
                    consent = undefined;
                    if (journal) journal.archive = undefined;
                }
            },
            eventLogsMembersOpenSaved: { type: "button", title: savedTitle, onPress() { void manageArchive("open"); } },
            eventLogsMembersDeleteSaved: { type: "button", title: deleteTitle, onPress() { void manageArchive("delete"); } }
        })
    });

    function selectedScope(): MessageLogScope | undefined {
        if (!active) return;
        try {
            const { currentUserId: accountId, channelId, guildId } = getPlace();
            if (isSnowflake(accountId) && isSnowflake(channelId) && isSnowflake(guildId)
                && (account === undefined || account === accountId)) return { accountId, channelId, guildId };
        } catch { }
    }

    function selected() {
        if (settings.eventLogsMembersEnabled === true) return selectedScope();
    }

    function close() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function forget(expected: OpenJournal) {
        if (expected.kind === "live" && journal === expected) {
            journal = undefined;
            expected.pending.clear();
            expected.archive = undefined;
        } else if (expected.kind === "saved" && history === expected) {
            history = undefined;
        } else return;
        expected.entries.length = 0;
        if (view?.expected === expected) close();
    }

    function stop() {
        consent = undefined;
        archiveRequest = undefined;
        if (journal) forget(journal);
        if (history) forget(history);
    }

    function current(expected: OpenJournal) {
        if (expected !== (expected.kind === "live" ? journal : history)) return false;
        const time = now();
        const scope = expected.kind === "live" ? selected() : selectedScope();
        if (time >= expected.started && time - expected.started < lifetime && sameLogScope(expected.scope, scope)) {
            if (expected.kind === "live") return true;
            try {
                if (expected.entries.every(entry => entry.at + memberHistoryLifetimeMs > time)
                    && savedStorage?.get(memberHistoryKey(expected.scope.accountId)) === expected.original) return true;
            } catch { }
        }
        forget(expected);
        return false;
    }

    async function watch(expected: Journal) {
        try {
            while (current(expected)) await sleep(Math.min(1_000, Math.max(1, expected.started + lifetime - now())));
        } catch { forget(expected); }
    }

    async function verifySaved(expected: SavedJournal) {
        if (!current(expected)) return false;
        if (await verifyArchiveScope(expected.scope)) return current(expected);
        forget(expected);
        return false;
    }

    async function verifyArchiveScope(scope: MessageLogScope) {
        const args = logScopeArgs(scope);
        if (!args) return false;
        try {
            const rows = await cache.sql<CachedChannelPermissions>(memberHistoryAccess, ...args,
                scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId));
            const permissions = rows.length === 1 ? effectiveCachedPermissions(scope, rows[0]) : undefined;
            return permissions !== undefined && (permissions & viewChannel) !== 0n;
        } catch { return false; }
    }

    async function watchSaved(expected: SavedJournal) {
        let nextCheck = expected.started + 5_000;
        try {
            while (current(expected)) {
                await sleep(Math.min(1_000, Math.max(1, expected.started + lifetime - now())));
                if (now() >= nextCheck) {
                    if (!await verifySaved(expected)) return;
                    nextCheck = now() + 5_000;
                }
            }
        } catch { forget(expected); }
    }

    async function exportEntries(expected: OpenJournal, entries: readonly Member[], stillShown: () => boolean) {
        if (!offer || exportInFlight || !entries.length || !stillShown()) return;
        const notify = (message: string) => { if (stillShown()) ui.toast?.(message); };
        async function verified() {
            if (!stillShown()) return false;
            const allowed = expected.kind === "saved" ? await verifyArchiveScope(expected.scope) : await verifyMessageLogScope(cache, expected.scope);
            if (!stillShown()) return false;
            if (!allowed) {
                forget(expected);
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
                text: expected.kind === "saved"
                    ? "Enregistrer les heures, les types d’événements et les identifiants affichés dans un fichier texte local ?"
                    : "Enregistrer dans un fichier texte local les heures, les événements et les noms affichés pour cette sélection ?",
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

    async function copyMember(expected: OpenJournal, visible: readonly Member[], stillShown: () => boolean) {
        if (!copy || copyInFlight || !stillShown()) return;
        const authorized = async () => {
            if (!stillShown()) return false;
            const allowed = await verifyArchiveScope(expected.scope);
            if (!stillShown()) return false;
            if (!allowed && expected.kind === "saved") forget(expected);
            return allowed;
        };
        copyInFlight = true;
        try {
            if (!await authorized()) return;
            const entries = visible.filter(entry => expected.entries.includes(entry));
            if (!entries.length) return;
            const choice = await ask({
                title: copyTitle,
                text: "Choisis une arrivée ou un départ affiché dans cette page.",
                options: [...entries.map(({ label, kind, at }) => `${label} · ${eventLabels[kind]} · ${new Date(at).toISOString()}`), "Annuler"]
            });
            if (!Number.isInteger(choice) || choice < 0 || choice >= entries.length) return;
            const entry = entries[choice];
            const currentEntry = () => stillShown() && expected.entries.includes(entry);
            if (!currentEntry() || !await authorized() || !currentEntry()) return;
            copy(entry.id);
            ui.toast?.("Identifiant du membre copié.");
        } catch {
            if (stillShown()) ui.toast?.("Impossible de copier l’identifiant du membre.");
        } finally { copyInFlight = false; }
    }

    async function clearSavedFilter(expected: SavedJournal, entries: readonly Member[], stillShown: () => boolean, refresh: () => void) {
        if (!savedStorage || archiveRequest || !stillShown()) return;
        const request = archiveRequest = {};
        const selected = new Set(entries);
        const stillSelected = () => archiveRequest === request && stillShown() && entries.every(entry => expected.entries.includes(entry));
        const { scope } = expected;
        try {
            if (!await verifySaved(expected) || !stillSelected()) return;
            const choice = await ask({
                title: clearFilterTitle,
                text: `Supprimer ${selected.size === 1 ? "l’événement de ce filtre" : `les ${selected.size} événements de ce filtre`} dans l’historique enregistré de ce serveur ?`,
                options: ["Effacer les événements du filtre", "Annuler"]
            });
            if (choice !== 0 || !stillSelected() || !await verifySaved(expected) || !stillSelected()) return;
            const original = expected.original;
            const archive = readMemberHistory(original, scope.accountId, now());
            const server = archive?.guilds.find(guild => guild.guildId === scope.guildId);
            if (!archive || !server) return;
            const keys = new Set(entries.map(memberStampKey));
            const remaining = server.entries.filter(entry => !keys.has(memberStampKey(entry)));
            if (!remaining.length || server.entries.length - remaining.length !== keys.size) return;
            const guilds = archive.guilds.map(guild => guild === server ? { ...guild, entries: remaining } : guild);
            const result = writeMemberHistory(savedStorage, scope.accountId, archive, guilds, stillSelected);
            if (journal?.archive?.original === original && sameLogScope(journal.scope, scope)) journal.archive = result;
            if (result.original === undefined) return forget(expected);
            expected.original = result.original;
            expected.entries = expected.entries.filter(entry => !selected.has(entry));
            refresh();
            if (current(expected)) ui.toast?.("Les événements du filtre ont été effacés de l’historique enregistré.");
        } catch {
            if (stillShown()) ui.toast?.("Impossible d’effacer les événements du filtre.");
        } finally { if (archiveRequest === request) archiveRequest = undefined; }
    }

    function show(expected: OpenJournal, requestedPage = 0, query = "") {
        if (!current(expected)) return;
        close();
        const ticket: NonNullable<typeof view> = { expected };
        view = ticket;
        const stillShown = () => view === ticket && current(expected);
        const search = searchKey(query);
        const entries = expected.entries.filter(member => (expected.filter === "all" || member.kind === expected.filter)
            && (!search || searchKey(member.label).includes(search) || searchKey(eventLabels[member.kind]).includes(search)));
        const last = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
        const page = Math.min(requestedPage, last);
        const start = page * pageSize;
        const visible = entries.slice(start, start + pageSize);
        const sections: Section[] = visible.map(entry => ({
            type: "text",
            title: eventLabels[entry.kind],
            text: entry.label + "\n" + new Date(entry.at).toISOString()
        }));
        if (!sections.length) sections.push({ type: "text", text: query
            ? "Aucun événement ne correspond à la recherche." : "Aucun événement confirmé pour ce filtre." });
        if (expected.kind === "saved") sections.push({ type: "text", text: "Les événements enregistrés expirent après 24 h." });
        else if (expected.archive) sections.push({
            type: "text", text: "Pour cette session, les nouveaux événements vérifiés sont conservés sans nom ni contenu de message."
        });
        function redraw(page: number, query: string) {
            if (!stillShown()) return;
            if (expected.kind === "live") show(expected, page, query);
            else void verifySaved(expected).then(allowed => {
                if (allowed && stillShown()) show(expected, page, query);
            });
        }
        if (ui.supportsRevocablePageInput === true) sections.push({
            type: "input", label: "Rechercher par membre ou événement", initial: query, maxLength: maxQueryLength,
            onSubmit(value) {
                if (!stillShown()) return;
                if (typeof value !== "string" || value.length > maxQueryLength || unsafeQuery.test(value)) {
                    return ui.toast?.("Saisis une recherche sur une seule ligne.");
                }
                redraw(0, value.trim());
            }
        });
        const go = (page: number) => redraw(page, query);
        async function filter() {
            if (!stillShown() || ticket.filtering || exportInFlight) return;
            ticket.filtering = true;
            try {
                const index = await ask({ title: "Filtrer le journal", text: "Choisis les événements à afficher.",
                    options: filters.map(key => labels[key]) });
                if (!stillShown() || !Number.isInteger(index) || index < 0 || index >= filters.length) return;
                if (expected.kind === "saved" && (!await verifySaved(expected) || !stillShown())) return;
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
        if (query) actions.push({ label: "Effacer la recherche", onPress() { redraw(0, ""); } });
        if (copy && visible.length) actions.push({
            label: copyTitle, onPress() { if (!ticket.filtering) void copyMember(expected, visible, stillShown); }
        });
        if (offer && entries.length) actions.push({
            label: exportTitle, onPress() { if (!ticket.filtering) void exportEntries(expected, entries, stillShown); }
        });
        if (expected.kind === "saved") {
            if (entries.length && entries.length < expected.entries.length) actions.push({
                label: clearFilterTitle, onPress() {
                    if (!ticket.filtering) void clearSavedFilter(expected, entries, stillShown, () => show(expected, page, query));
                }
            });
            actions.push({ label: deleteTitle, onPress() { if (stillShown()) void manageArchive("delete", stillShown); } });
            if (journal && current(journal)) actions.push({
                label: "Revenir au suivi en cours", onPress() {
                    if (!stillShown() || !journal || !current(journal)) return;
                    forget(expected);
                    show(journal);
                }
            });
        } else {
            if (savedStorage) actions.push({ label: savedTitle, onPress() { if (stillShown()) void manageArchive("open", stillShown); } });
            actions.push({ label: expected.archive ? "Arrêter le suivi" : "Arrêter et effacer", onPress() {
                if (stillShown()) forget(expected);
            } });
        }
        sections.push({ type: "buttons", buttons: actions });
        try {
            const shown = open({ title: expected.kind === "saved" ? savedTitle : title, sections, onClose() {
                if (view !== ticket) return;
                view = undefined;
                if (expected.kind === "saved") forget(expected);
            } });
            if (stillShown()) ticket.page = shown;
            else shown.revoke();
        } catch { if (view === ticket) view = undefined; }
    }

    async function start(scope: MessageLogScope) {
        if (journal && current(journal)) return show(journal);
        if (consent || archiveRequest) return;
        const ticket = consent = {};
        const remembering = savedStorage && settings.eventLogsMembersRemember === true;
        const stillSelected = () => consent === ticket && sameLogScope(scope, selected());
        try {
            if (!await verifyMessageLogScope(cache, scope) || !stillSelected()) return;
            const choice = await ask({
                title, text: remembering
                    ? "Suivre les arrivées et départs de ce serveur pendant 30 minutes ? Pour cette session, les heures, types d’événements et identifiants vérifiés sont conservés pendant 24 h sur cet appareil."
                    : "Suivre pendant 30 minutes les arrivées et départs de ce serveur ? Le journal reste en mémoire et s’efface si tu quittes le salon ou changes de compte.",
                options: ["Démarrer pour ce salon", "Annuler"]
            });
            if (choice !== 0 || !stillSelected() || !await verifyMessageLogScope(cache, scope) || !stillSelected()) return;
            const started = now();
            if (!Number.isFinite(started)) return;
            const next: Journal = { kind: "live", scope, started, entries: [], pending: new Map(), filter: "all" };
            if (remembering && settings.eventLogsMembersRemember === true) {
                if (await verifyArchiveScope(scope) && stillSelected()) {
                    try { next.archive = loadArchive(scope.accountId, stillSelected); } catch { }
                }
                if (!next.archive && stillSelected()) ui.toast?.("Impossible de vérifier l’historique enregistré. Le suivi reste en mémoire.");
            }
            if (!stillSelected()) return;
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

    function loadArchive(accountId: string, stillSelected: () => boolean) {
        if (!savedStorage) return;
        const archive = readMemberHistory(savedStorage.get(memberHistoryKey(accountId)), accountId, now());
        if (!stillSelected()) return;
        return archive?.pruned ? writeMemberHistory(savedStorage, accountId, archive, archive.guilds, stillSelected) : archive;
    }

    async function manageArchive(action: "open" | "delete", origin?: () => boolean) {
        if (!savedStorage || archiveRequest || consent) return;
        const scope = selectedScope();
        if (!scope) return ui.toast?.("Ouvre un salon textuel du serveur concerné.");
        const request = archiveRequest = {};
        const sameSelection = () => archiveRequest === request && sameLogScope(scope, selectedScope());
        const stillSelected = () => sameSelection() && (origin?.() ?? true);
        const notify = (text: string) => { if (sameSelection()) ui.toast?.(text); };
        try {
            if (!await verifyArchiveScope(scope) || !stillSelected()) return;
            const archive = loadArchive(scope.accountId, stillSelected);
            if (!archive) return notify("Impossible de vérifier l’historique enregistré.");
            const saved = archive.guilds.find(guild => guild.guildId === scope.guildId);
            if (archive.original === undefined || !saved) return notify("Aucun événement enregistré pour ce serveur.");
            if (action === "open") {
                if (!stillSelected()) return;
                if (history) forget(history);
                const next: SavedJournal = {
                    kind: "saved", scope, started: now(), filter: "all", original: archive.original,
                    entries: saved.entries.map(entry => ({ ...entry, label: "Membre " + entry.id }))
                };
                history = next;
                show(next);
                void watchSaved(next);
            } else {
                const choice = await ask({
                    title: deleteTitle,
                    text: "Supprimer les événements enregistrés pour ce serveur ? L’enregistrement de cette session sera arrêté.",
                    options: ["Effacer l’historique", "Annuler"]
                });
                if (choice !== 0 || !stillSelected() || !await verifyArchiveScope(scope) || !stillSelected()) return;
                writeMemberHistory(savedStorage, scope.accountId, archive, archive.guilds.filter(guild => guild !== saved), stillSelected);
                if (journal && sameLogScope(journal.scope, scope)) {
                    journal.archive = undefined;
                    if (view?.expected === journal) show(journal);
                }
                if (history && sameLogScope(history.scope, scope)) forget(history);
                notify("L’historique enregistré de ce serveur a été effacé.");
            }
        } catch {
            notify(action === "open" ? "Impossible d’ouvrir l’historique enregistré."
                : "Impossible d’effacer l’historique enregistré. Relance l’effacement si la liste a changé.");
        }
        finally { if (archiveRequest === request) archiveRequest = undefined; }
    }

    async function persist(expected: Journal, event: Member) {
        const { scope } = expected;
        if (!expected.archive || !savedStorage || settings.eventLogsMembersRemember !== true || !current(expected)) return;
        const allowed = await verifyArchiveScope(scope);
        const { archive } = expected;
        if (!current(expected) || !archive || !expected.entries.includes(event)) return;
        if (!allowed) {
            expected.archive = undefined;
            if (history && sameLogScope(history.scope, scope)) forget(history);
            ui.toast?.("L’accès à l’historique enregistré n’a pas pu être vérifié. Le suivi reste en mémoire.");
            return;
        }
        const { kind, id, at } = event;
        const stamp: MemberEventStamp = kind === "joined" ? { kind, id, at, joinedAt: event.joinedAt } : { kind, id, at };
        try {
            const guilds = archiveMemberEvent(archive, scope.guildId, stamp, now());
            expected.archive = writeMemberHistory(savedStorage, scope.accountId, archive, guilds,
                () => settings.eventLogsMembersRemember === true && current(expected));
            if (history && history.scope.accountId === scope.accountId) current(history);
        } catch {
            expected.archive = undefined;
            if (current(expected)) ui.toast?.("Impossible de conserver l’historique. Le suivi reste en mémoire.");
        }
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
                expected.entries.length = Math.min(expected.entries.length, membersPerHistory);
                await persist(expected, event);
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
        const journals = [journal, history].filter((expected): expected is OpenJournal =>
            !!expected && expected.scope.accountId === accountId && current(expected));
        if (!journals.length) return;
        const { scope } = journals[0];
        const combined = new Map<string, Member>();
        for (const expected of [...journals].reverse()) {
            for (const entry of expected.entries) combined.set(memberStampKey(entry), entry);
        }
        const stillCurrent = () => journals.every(current);
        return makeEventTimelineSnapshot("members", [...combined.values()],
            entry => ({ at: entry.at, title: eventLabels[entry.kind], detail: entry.label }),
            stillCurrent, entry => journals.some(expected => expected.entries.includes(entry)),
            async entries => {
                for (const expected of journals) {
                    const allowed = expected.kind === "saved" ? await verifySaved(expected) : await verifyMessageLogScope(cache, scope);
                    if (!allowed || !stillCurrent()) return;
                }
                return entries;
            }, { guildId: scope.guildId });
    };

    host.onAccountSwitch(next => { account = isSnowflake(next) ? next : null; stop(); });
    host.onUnload(() => { active = false; stop(); });
    return {
        title, description: "Vérifie les arrivées et départs dans le serveur actif et les affiche pendant une session locale.",
        timeline, buttons: [{ label: title, onPress: browse },
            ...(savedStorage ? [{ label: savedTitle, onPress() { void manageArchive("open"); } }] : [])]
    };
}
