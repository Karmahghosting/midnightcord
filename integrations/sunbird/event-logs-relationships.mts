/* Midnightcord port of the EventLogs relationship journal. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, messageLogCacheRetryMs, type MessageLogStores } from "./message-log-cache-scope.mts";
import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import type { MessageLogArchiveStorage } from "./message-logger-archive.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type RelationshipType = 1 | 2 | 3 | 4;
type Relationship = { type: RelationshipType; name?: string; };
type Event = { id?: unknown; type?: unknown; user?: { id?: unknown; }; };
type Row = { owner: unknown; count: unknown; id: unknown; type: unknown; name: unknown; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; title?: string; text: string; } | { type: "buttons"; buttons: Button[]; };
type Page = { revoke(): void; };
type JournalEntry = Relationship & { id: string; at: number; removed: boolean; unread: boolean; restored?: true; };
type Filter = "all" | "friends" | "requests" | "blocks";
type Journal = {
    account: string;
    expires: number;
    baseline: Map<string, Relationship>;
    pending: Map<string, object>;
    entries: JournalEntry[];
    dismissed: WeakSet<JournalEntry>;
    filter: Filter;
    saved?: { value: string | undefined; };
};

interface Host {
    settings: { define(schema: {
        eventLogsRelationshipsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsRelationshipsKeep?: { type: "switch"; title: string; default: boolean; onChange(): void; };
        eventLogsRelationshipsOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly eventLogsRelationshipsEnabled: boolean; readonly eventLogsRelationshipsKeep?: boolean; }; };
    gateway?: { relationshipAdd?: unknown; relationshipUpdate?: unknown; relationshipRemove?: unknown; };
    hook?(signal: unknown, hooks: { after(payload: Event, ok: boolean): void; }): void;
    stores?: MessageLogStores;
    storage?: Pick<MessageLogArchiveStorage, "get" | "set" | "delete">;
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): { currentUserId?: string | null; };
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Journal de mes relations Discord";
const clearFilterTitle = "Effacer les événements du filtre affiché";
const copyTitle = "Copier l’identifiant d’un contact";
const lifetime = 30 * 60_000;
const maxRelationships = 1_500;
const maxPending = 24;
const maxEntries = 48;
const pageSize = 6;
const maxSavedLength = 16_384;
const savedKey = (account: string) => "midnightcord.event-logs-relationships.v1:" + account;

const ownerSql = `owner AS (
    SELECT ?1 AS account FROM meta WHERE k = 'me' AND JSON_EXTRACT(${logCacheDocument}, '$.id') = ?1
)`;

function relationshipQuery(exact: boolean) {
    const keys = exact ? "k IN (?2, ?3)" : `LENGTH(k) BETWEEN 17 AND 20 LIMIT ${maxRelationships + 1}`;
    return `WITH ${ownerSql}, documents AS (
    SELECT LTRIM(k, '0') AS key_id, ${logCacheDocument} AS doc FROM relationships
    WHERE EXISTS (SELECT 1 FROM owner) AND ${keys}
), identities AS (
    SELECT key_id, JSON_EXTRACT(doc, '$.id') AS id, doc, COUNT(*) OVER (PARTITION BY key_id) AS instances
    FROM documents
), valid AS (
    SELECT id, JSON_EXTRACT(doc, '$.type') AS type,
        SUBSTR(COALESCE(JSON_EXTRACT(doc, '$.user.global_name'), JSON_EXTRACT(doc, '$.user.username')), 1, 129) AS name
    FROM identities
    WHERE id = key_id AND id <> ?1 AND instances = 1
        AND JSON_TYPE(doc, '$.type') = 'integer'
        AND JSON_EXTRACT(doc, '$.type') IN (1, 2, 3, 4)
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND (COALESCE(JSON_TYPE(doc, '$.user'), 'null') = 'null' OR JSON_EXTRACT(doc, '$.user.id') = id)
)
SELECT account AS owner, (SELECT COUNT(*) FROM documents) AS count, NULL AS id, NULL AS type, NULL AS name FROM owner
UNION ALL SELECT NULL, NULL, id, type, name FROM valid`;
}

const baselineSql = relationshipQuery(false);
const exactSql = relationshipQuery(true);
const localOwnerSql = `WITH ${ownerSql} SELECT account AS owner FROM owner`;

const lifecycleLabels = {
    1: { added: "Ami ajouté", removed: "Ami retiré", category: "friends" },
    2: { added: "Compte bloqué", removed: "Compte débloqué", category: "blocks" },
    3: { added: "Demande d’ami reçue", removed: "Demande reçue retirée", category: "requests" },
    4: { added: "Demande d’ami envoyée", removed: "Demande envoyée retirée", category: "requests" }
} as const;
const filterLabels = { all: "Toutes", friends: "Amis", requests: "Demandes d’ami", blocks: "Blocages" };
const filters = Object.keys(filterLabels) as Filter[];

function isRelationshipType(value: unknown): value is RelationshipType {
    return value === 1 || value === 2 || value === 3 || value === 4;
}

function decode(account: string, rows: Row[], exact?: string) {
    const first = rows[0];
    if (first?.owner !== account || first.id !== null || typeof first.count !== "number"
        || !Number.isInteger(first.count) || first.count < 0 || first.count > (exact ? 1 : maxRelationships)
        || rows.length > first.count + 1) return;
    const relations = new Map<string, Relationship>();
    for (const { id, type, name } of rows.slice(1)) {
        if (!isSnowflake(id) || id === account || (exact && id !== exact) || relations.has(id) || !isRelationshipType(type)) return;
        relations.set(id, { type, name: safeProfileName(name) ?? undefined });
    }
    return { relations, count: first.count };
}

function readSavedEntries(raw: unknown, account: string, now: number): JournalEntry[] | undefined {
    if (raw === undefined) return [];
    if (typeof raw !== "string" || raw.length > maxSavedLength) return;
    const saved: { version?: unknown; account?: unknown; entries?: unknown; } | null = JSON.parse(raw);
    if (saved?.version !== 1 || saved.account !== account || !Array.isArray(saved.entries) || saved.entries.length > maxEntries) return;
    const entries: JournalEntry[] = [];
    for (const entry of saved.entries) {
        if (!entry || !isSnowflake(entry.id) || entry.id === account || !isRelationshipType(entry.type)
            || typeof entry.removed !== "boolean" || !Number.isSafeInteger(entry.at) || entry.at <= 0 || entry.at > now) return;
        entries.push({ id: entry.id, type: entry.type, removed: entry.removed, at: entry.at,
            name: safeProfileName(entry.name) ?? undefined, unread: false, restored: true });
    }
    return entries;
}

export function registerEventLogsRelationships(host: Host, now = Date.now) {
    const { ui, gateway, stores } = host;
    if (!gateway || typeof host.hook !== "function" || typeof stores?.sql !== "function" || typeof host.sleep !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.showSheet !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.openRevocablePage !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const signals = new Map<unknown, boolean>();
    for (const signal of [gateway.relationshipAdd, gateway.relationshipUpdate]) {
        if (signal != null) signals.set(signal, false);
    }
    if (gateway.relationshipRemove != null && !signals.has(gateway.relationshipRemove)) signals.set(gateway.relationshipRemove, true);
    if (!signals.size) return;

    const getPlace = ui.currentPlace.bind(ui);
    const showSheet = ui.showSheet.bind(ui);
    const copy = typeof ui.copy === "function" ? ui.copy.bind(ui) : undefined;
    const open = ui.openRevocablePage.bind(ui);
    const sql = stores.sql.bind(stores);
    const wait = host.sleep.bind(host);
    const storage = host.storage;
    const canStore = typeof storage?.get === "function" && typeof storage.set === "function" && typeof storage.delete === "function";
    let active = true;
    let knownAccount: string | null | undefined;
    let journal: Journal | undefined;
    let page: Page | undefined;
    let view: object | undefined;
    let dialog: object | undefined;

    let acceptsEvents = false;
    try {
        for (const [signal, removed] of signals) {
            host.hook(signal, { after(payload, ok) { if (acceptsEvents && ok) void observe(payload, removed); } });
        }
    } catch { return; }
    const settings = host.settings.define({
        eventLogsRelationshipsEnabled: { type: "switch", title: "Autoriser un journal local de mes relations Discord", default: false, onChange: stop },
        ...(canStore && { eventLogsRelationshipsKeep: {
            type: "switch", title: "Conserver le journal des relations sur cet appareil", default: false, onChange: stop
        } }),
        eventLogsRelationshipsOpen: { type: "button", title, onPress: browse }
    });
    acceptsEvents = true;

    function foreground() {
        if (!active || settings.eventLogsRelationshipsEnabled !== true) return;
        try {
            const id = getPlace().currentUserId;
            if (isSnowflake(id) && (knownAccount === undefined || knownAccount === id)) return id;
        } catch { }
    }

    function close() {
        const previous = page;
        page = undefined;
        view = undefined;
        try { previous?.revoke(); } catch { }
    }

    function stop() {
        const previous = journal;
        journal = undefined;
        if (previous) {
            previous.baseline.clear();
            previous.pending.clear();
            previous.entries.length = 0;
        }
        dialog = undefined;
        close();
    }

    function current(expected: Journal) {
        if (journal !== expected) return false;
        if (foreground() === expected.account && now() < expected.expires) return true;
        stop();
        return false;
    }

    async function ownsCache(account: string) {
        try {
            const rows = await sql<{ owner: unknown; }>(localOwnerSql, account);
            return rows.length === 1 && rows[0].owner === account;
        } catch { return false; }
    }

    function browse() {
        const account = foreground();
        if (!account) return ui.toast?.("Active le journal et ouvre les réglages depuis ton compte Discord.");
        void start(account);
    }

    async function start(account: string) {
        if (journal) current(journal);
        if (dialog) return;
        const ticket = dialog = {};
        const stillSelected = () => dialog === ticket && foreground() === account;
        try {
            if (!await ownsCache(account) || !stillSelected()) return;
            if (journal && current(journal)) return display(journal);
            if (!stillSelected()) return;
            const keep = canStore && settings.eventLogsRelationshipsKeep === true;
            const choice = await showSheet({
                title, text: "Suivre pendant 30 minutes les changements de tes amis, demandes et blocages ? "
                    + (keep ? "Les 48 derniers événements confirmés restent dans le stockage local Sunbird de ce compte après la session."
                        : "Le journal reste en mémoire."),
                options: ["Démarrer le journal", "Annuler"]
            });
            if (choice !== 0 || !stillSelected()) return;
            const baseline = decode(account, await sql<Row>(baselineSql, account));
            if (!stillSelected()) return;
            if (!baseline) return ui.toast?.("Sunbird ne peut pas vérifier les relations de ce compte.");
            let stored: Journal["saved"];
            let entries: JournalEntry[] = [];
            if (keep) {
                try {
                    const value = storage.get(savedKey(account));
                    const saved = readSavedEntries(value, account, now());
                    if (saved && (value === undefined || typeof value === "string")) {
                        stored = { value };
                        entries = saved;
                    }
                } catch { }
                if (!stillSelected()) return;
                if (!stored) ui.toast?.("Impossible de relire le journal enregistré. Le suivi reste en mémoire.");
            }
            const expected = journal = {
                account, expires: now() + lifetime, baseline: baseline.relations, pending: new Map(), entries,
                dismissed: new WeakSet<JournalEntry>(), filter: "all", saved: stored
            };
            display(expected);
            void watch(expected);
        } catch { if (stillSelected()) ui.toast?.("Impossible d’ouvrir le journal des relations."); }
        finally { if (dialog === ticket) dialog = undefined; }
    }

    async function watch(expected: Journal) {
        try {
            while (current(expected)) await wait(Math.min(1_000, Math.max(1, expected.expires - now())));
        } catch { if (journal === expected) stop(); }
    }

    function save(expected: Journal) {
        const saved = expected.saved;
        if (!canStore || !saved || !current(expected)) return;
        try {
            const key = savedKey(expected.account);
            if (storage.get(key) !== saved.value) throw new Error("Saved relationship journal changed");
            if (!current(expected)) return;
            const entries = expected.entries.map(({ id, type, at, removed, name }) => ({ id, type, at, removed, name }));
            const value = JSON.stringify({ version: 1, account: expected.account, entries });
            if (value.length > maxSavedLength) throw new Error("Saved relationship journal exceeds the size limit");
            storage.set(key, value);
            if (storage.get(key) !== value) throw new Error("Saved relationship journal could not be written");
            saved.value = value;
        } catch {
            if (current(expected)) {
                expected.saved = undefined;
                ui.toast?.("Impossible d’enregistrer le journal. Le suivi reste en mémoire.");
            }
        }
    }

    async function eraseSaved(expected: Journal, visible: () => boolean) {
        if (!canStore || !visible() || dialog) return;
        const ticket = dialog = {};
        const allowed = () => dialog === ticket && visible();
        try {
            if (!await ownsCache(expected.account) || !allowed()) return;
            const key = savedKey(expected.account);
            const previous = storage.get(key);
            if (!allowed()) return;
            if (previous === undefined) return ui.toast?.("Aucun journal enregistré pour ce compte.");
            const choice = await showSheet({
                title: "Effacer l’historique enregistré", text: "Supprimer les événements de relations conservés sur cet appareil pour ce compte ?",
                options: ["Effacer l’historique", "Annuler"]
            });
            if (choice !== 0 || !allowed() || !await ownsCache(expected.account) || !allowed()) return;
            if (storage.get(key) !== previous) return ui.toast?.("Le journal enregistré a changé. Relance l’effacement.");
            if (!allowed()) return;
            storage.delete(key);
            if (storage.get(key) !== undefined || !allowed()) return;
            if (expected.saved) {
                expected.saved.value = undefined;
                expected.entries.length = 0;
            }
            display(expected);
        } catch { if (allowed()) ui.toast?.("Impossible d’effacer le journal enregistré."); }
        finally { if (dialog === ticket) dialog = undefined; }
    }

    async function clearFilter(expected: Journal, entries: readonly JournalEntry[], visible: () => boolean) {
        if (dialog || !visible()) return;
        const selected = new Set(entries.filter(entry => expected.entries.includes(entry) && !expected.dismissed.has(entry)));
        const count = selected.size;
        if (!count) return;
        const ticket = dialog = {};
        const allowed = () => dialog === ticket && visible();
        try {
            if (!await ownsCache(expected.account) || !allowed()) return;
            const choice = await showSheet({
                title: clearFilterTitle,
                text: `Retirer ${count === 1 ? "l’événement affiché" : `les ${count} événements affichés`} par ce filtre de la session en cours ?${expected.saved ? " L’historique enregistré se gère depuis « Effacer l’historique enregistré »." : ""}`,
                options: ["Effacer de la session", "Annuler"]
            });
            if (choice !== 0 || !allowed() || !await ownsCache(expected.account) || !allowed()) return;
            if (expected.saved) {
                // Keep the confirmed entries used for subsequent writes to the opt-in archive.
                for (const entry of selected) expected.dismissed.add(entry);
            } else expected.entries = expected.entries.filter(entry => !selected.has(entry));
            display(expected);
        } catch { if (allowed()) ui.toast?.("Impossible d’effacer les événements du filtre."); }
        finally { if (dialog === ticket) dialog = undefined; }
    }

    async function copyContact(expected: Journal, displayed: readonly JournalEntry[], visible: () => boolean) {
        if (!copy || dialog || !visible()) return;
        const ticket = dialog = {};
        const allowed = () => dialog === ticket && visible();
        const retained = (entry: JournalEntry) => expected.entries.includes(entry) && !expected.dismissed.has(entry);
        const archiveMatches = () => {
            const value = expected.saved?.value;
            try { return value !== undefined && storage?.get(savedKey(expected.account)) === value; }
            catch { return false; }
        };
        try {
            if (!await ownsCache(expected.account) || !allowed()) return;
            const archived = displayed.some(entry => entry.restored) && archiveMatches();
            const choices = displayed.filter(entry => retained(entry) && (!entry.restored || archived));
            if (!choices.length || !allowed()) return;
            const index = await showSheet({
                title: copyTitle,
                text: "Choisis un événement affiché sur cette page.",
                options: [...choices.map(entry => [
                    entry.name ?? entry.id, lifecycleLabels[entry.type][entry.removed ? "removed" : "added"], new Date(entry.at).toISOString()
                ].join(" · ")), "Annuler"]
            });
            const entry = Number.isInteger(index) && index >= 0 ? choices[index] : undefined;
            if (!entry || !allowed() || !retained(entry) || !await ownsCache(expected.account)) return;
            if (entry.restored && !archiveMatches()) return;
            if (!allowed() || !retained(entry)) return;
            copy(entry.id);
            ui.toast?.("Identifiant du contact copié.");
        } catch { if (allowed()) ui.toast?.("Impossible de copier l’identifiant du contact."); }
        finally { if (dialog === ticket) dialog = undefined; }
    }

    function display(expected: Journal, requestedPage = 0) {
        if (!current(expected)) return;
        close();
        const generation = view = {};
        const visible = () => view === generation && current(expected);
        const entries = expected.entries
            .filter(entry => !expected.dismissed.has(entry)
                && (expected.filter === "all" || lifecycleLabels[entry.type].category === expected.filter))
            .sort((left, right) => right.at - left.at);
        const last = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
        const position = Math.min(requestedPage, last);
        const offset = position * pageSize;
        const displayed = entries.slice(offset, offset + pageSize);
        const sections: Section[] = displayed.map(entry => ({
            type: "text", title: lifecycleLabels[entry.type][entry.removed ? "removed" : "added"],
            text: (entry.name ?? entry.id) + " · " + new Date(entry.at).toISOString().replace("T", " ").slice(0, 19) + " UTC"
        }));
        if (!sections.length) sections.push({ type: "text",
            text: expected.filter === "all" ? "Aucun changement confirmé depuis l’ouverture du journal." : "Aucun événement pour ce filtre." });
        const goto = async (target: number, filter = expected.filter) => {
            if (!visible() || !await ownsCache(expected.account) || !visible()) return;
            expected.filter = filter;
            display(expected, target);
        };
        const actions: Button[] = [{ label: "Actualiser", onPress() { void goto(0); } }];
        if (copy && displayed.length) actions.push({ label: copyTitle, onPress() { void copyContact(expected, displayed, visible); } });
        if (position > 0) actions.push({ label: "Plus récents", onPress() { void goto(position - 1); } });
        if (position < last) actions.push({ label: "Plus anciens", onPress() { void goto(position + 1); } });
        if (expected.filter !== "all" && entries.length) {
            actions.push({ label: clearFilterTitle, onPress() { void clearFilter(expected, entries, visible); } });
        }
        if (canStore) actions.push({ label: "Effacer l’historique enregistré", onPress() { void eraseSaved(expected, visible); } });
        actions.push({ label: expected.saved ? "Arrêter le suivi" : "Arrêter et effacer", onPress() { if (visible()) stop(); } });
        sections.push({ type: "buttons", buttons: filters.filter(filter => filter !== expected.filter)
            .map(filter => ({ label: filterLabels[filter], onPress() { void goto(0, filter); } })) });
        sections.push({ type: "buttons", buttons: actions });
        try {
            const opened = open({ title, sections, onClose() {
                if (view === generation) {
                    page = undefined;
                    view = undefined;
                }
            } });
            if (visible()) page = opened;
            else opened.revoke();
        } catch { }
    }

    async function observe(payload: Event, removed: boolean) {
        const expected = journal;
        const id = payload?.id;
        const type = payload?.type;
        if (!expected || !current(expected) || !isSnowflake(id) || id === expected.account
            || (payload?.user != null && payload.user.id !== id) || (type != null && !isRelationshipType(type))) return;
        const previous = expected.baseline.get(id);
        if (removed ? (!previous || (type != null && previous.type !== type)) : !isRelationshipType(type)) return;
        if (expected.pending.size >= maxPending && !expected.pending.has(id)) return;
        const ticket = {};
        expected.pending.set(id, ticket);
        const stillCurrent = () => current(expected) && expected.pending.get(id) === ticket;
        const read = async () => decode(expected.account, await sql<Row>(exactSql, expected.account, id.padStart(20, "0"), id), id);
        const confirms = (witness: Awaited<ReturnType<typeof read>>) => !!witness
            && (removed ? witness.count === 0 : witness.relations.get(id)?.type === type);
        const at = now();
        try {
            let witness = await read();
            if (!stillCurrent()) return;
            if (!confirms(witness)) {
                await wait(messageLogCacheRetryMs);
                if (!stillCurrent()) return;
                witness = await read();
            }
            if (!stillCurrent() || !confirms(witness)) return;
            const verified = removed ? previous : witness?.relations.get(id);
            if (!verified) return;
            if (removed) expected.baseline.delete(id);
            else {
                if (!previous && expected.baseline.size >= maxRelationships) return;
                expected.baseline.set(id, verified);
                if (previous?.type === verified.type) return;
            }
            expected.entries.unshift({ ...verified, id, at, removed, unread: true });
            if (expected.entries.length > maxEntries) expected.entries.pop();
            save(expected);
        } catch { }
        finally { if (expected.pending.get(id) === ticket) expected.pending.delete(id); }
    }

    host.onAccountSwitch(account => { knownAccount = account; stop(); });
    const dispose = () => { active = false; stop(); };
    host.onUnload(dispose);
    const timeline: EventTimelineSource = async accountId => {
        const expected = journal;
        if (!expected || expected.account !== accountId || !current(expected)) return;
        return makeEventTimelineSnapshot("relationships", expected.entries.filter(entry => !expected.dismissed.has(entry)),
            entry => ({
                at: entry.at, title: lifecycleLabels[entry.type][entry.removed ? "removed" : "added"], detail: entry.name
            }),
            () => current(expected), entry => expected.entries.includes(entry) && !expected.dismissed.has(entry),
            async entries => await ownsCache(expected.account) ? entries : undefined,
            { readState: { unread: entry => entry.unread, markRead(entry) { entry.unread = false; } } });
    };
    return { title, dispose, timeline, buttons: [{ label: title, onPress: browse }] };
}
