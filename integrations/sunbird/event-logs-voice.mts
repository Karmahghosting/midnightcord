/* Midnightcord port of the EventLogs shared voice journal. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { encodeSunbirdText } from "./cloud-crypto.mts";
import { makeEventTimelineSnapshot, type EventTimelineSource } from "./event-logs-timeline.mts";
import { logCacheKey, logScopeArgs, verifiedPrivateLogChannel, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";
import { vcNarratorRoomSql } from "./vc-narrator.mts";

type Settings = {
    eventLogsVoiceEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    eventLogsVoiceOpen: { type: "button"; title: string; onPress(): void; };
};
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(value: string): void; };
type Page = { revoke(): void; };
type SaveResult = "saved" | "cancelled" | "exists" | "invalid-location" | "unavailable" | "failed";
type Signals = Partial<Record<"ready" | "voiceStateUpdate" | "voiceStateUpdateBatch" | "channelUpdate"
    | "channelDelete" | "channelRecipientAdd" | "channelRecipientRemove" | "callCreate" | "callDelete" | "guildCreate" | "guildDelete", unknown>>;
interface Host {
    gateway?: Signals;
    on?(signal: unknown, handler: (data: unknown, ok: boolean) => void): void;
    settings: { define(schema: Settings): { readonly eventLogsVoiceEnabled: boolean; }; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        supportsRevocablePageOnClose?: true;
        supportsRevocablePageInput?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
        offerFileDownload?(file: { filename: string; data: Uint8Array; }): Promise<SaveResult>;
        toast?(text: string): void;
    };
    stores?: MessageLogStores;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

type Field = "mic" | "sound" | "serverMute" | "stream";
type Voice = {
    id: string; guild: string | null; channel: string | null; session?: string;
    label?: string; flags: Partial<Record<Field, boolean>>;
};
type Call = {
    account: string; guild: string | null; channel: string; voice: Voice;
    // A complete snapshot can prove absence. Until consent, retain only the IDs and sessions of actual occupants.
    roster?: Map<string, string>;
};
type PrivatePeers = ReadonlyMap<string, string>;
type VerifiedCall = { privatePeers?: PrivatePeers; };
type Peer = { inside: boolean; session?: string; label?: string; flags: Voice["flags"]; };
type Entry = { label: string; detail: string; at: number; };
type Journal = { call: Call; expires: number; privatePeers?: PrivatePeers; peers: Map<string, Peer>; entries: Entry[]; };

const title = "Journal de mon appel vocal";
const lifetime = 30 * 60_000;
const pageSize = 6;
const maxEntries = 48;
const maxPeers = 64;
const maxGuildSnapshot = 512;
const maxPrivateRecipients = 32;
const privateScopeCheckInterval = 5_000;
const maxQueryLength = 128;
const maxExportBytes = 32 * 1024;
const exportTitle = "Exporter les événements vocaux";
const unsafeQuery = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;
const privateCallSql = verifiedPrivateLogChannel + `, participants AS (
    SELECT JSON_EXTRACT(doc, '$.type') AS kind,
        CASE WHEN JSON_TYPE(doc, '$.recipients') = 'array'
            AND JSON_ARRAY_LENGTH(doc, '$.recipients') BETWEEN 1 AND ${maxPrivateRecipients}
            THEN JSON_EXTRACT(doc, '$.recipients') END AS recipients
    FROM channel
    WHERE EXISTS (SELECT 1 FROM scope)
        AND EXISTS (SELECT 1 FROM owner WHERE JSON_TYPE(doc, '$.id') = 'text')
        AND JSON_TYPE(doc, '$.id') = 'text'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
), members_in_call AS (
    SELECT kind, CASE WHEN member.type = 'object' THEN member.value END AS member
    FROM participants CROSS JOIN JSON_EACH(recipients) AS member
    WHERE kind = 3 OR JSON_ARRAY_LENGTH(recipients) = 1
)
SELECT kind, JSON_EXTRACT(member, '$.id') AS id,
    CASE WHEN JSON_TYPE(member, '$.global_name') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(member, '$.global_name') AS BLOB)) <= 512
        THEN JSON_EXTRACT(member, '$.global_name') END AS globalName,
    CASE WHEN JSON_TYPE(member, '$.username') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(member, '$.username') AS BLOB)) <= 512
        THEN JSON_EXTRACT(member, '$.username') END AS username
FROM members_in_call`;
const fields = {
    mic: ["A rétabli son micro", "A coupé son micro"],
    sound: ["A rétabli son son", "A coupé son son"],
    serverMute: ["Micro rétabli par la modération", "Micro coupé par la modération"],
    stream: ["A arrêté son partage d’écran", "A lancé son partage d’écran"]
} satisfies Record<Field, [string, string]>;
const fieldNames = Object.keys(fields) as Field[];

function record(value: unknown): Record<string, unknown> | undefined {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function sessionId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 128 && !/\s/.test(value);
}

function samePrivatePeers(left: PrivatePeers | undefined, right: PrivatePeers | undefined) {
    if (!left || !right) return left === right;
    return left.size === right.size && [...left.keys()].every(id => right.has(id));
}

function searchKey(value: string) {
    return value.normalize("NFKC").toLowerCase();
}

function exportField(value: string) {
    return value.replace(/[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/gu, " ");
}

function voice(data: unknown): Voice | undefined {
    const row = record(data);
    if (!row || !isSnowflake(row.user_id) || (row.guild_id != null && !isSnowflake(row.guild_id))
        || (row.channel_id !== null && !isSnowflake(row.channel_id))) return;
    const session = sessionId(row.session_id) ? row.session_id : undefined;
    const member = record(row.member);
    const user = record(member?.user);
    const label = user?.id === row.user_id
        ? safeProfileName(member?.nick) ?? safeProfileName(user.global_name) ?? safeProfileName(user.username) ?? undefined : undefined;
    const guild = row.guild_id ?? null;
    const flags: Voice["flags"] = {};
    for (const [field, value] of [["mic", row.self_mute], ["sound", row.self_deaf], ["serverMute", guild && row.mute],
        ["stream", row.self_stream]] as const) {
        if (typeof value === "boolean") flags[field] = value;
    }
    // The full voice state omits self_stream when it is off. Partial updates prove no such transition.
    if (!("self_stream" in row) && session && flags.mic !== undefined && flags.sound !== undefined
        && typeof row.mute === "boolean" && typeof row.deaf === "boolean") flags.stream = false;
    return { id: row.user_id, guild, channel: row.channel_id, session, label, flags };
}

export function registerEventLogsVoice(host: Host, now = Date.now) {
    const { gateway, ui, stores } = host;
    if (gateway?.ready == null || gateway.voiceStateUpdate == null || typeof host.on !== "function"
        || typeof stores?.sql !== "function" || typeof ui.currentPlace !== "function" || typeof ui.showSheet !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.openRevocablePage !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function" || typeof host.sleep !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const sql = stores.sql.bind(stores);
    const open = ui.openRevocablePage.bind(ui);
    const ask = ui.showSheet.bind(ui);
    const offer = typeof ui.offerFileDownload === "function" ? ui.offerFileDownload.bind(ui) : undefined;
    const sleep = host.sleep.bind(host);
    let active = true;
    let foreground: string | null | undefined;
    let ready: { account: string; session: string; } | undefined;
    let call: Call | undefined;
    let journal: Journal | undefined;
    let prompt: object | undefined;
    let view: { page?: Page; } | undefined;
    let pendingView: object | undefined;
    let exportInFlight = false;
    const settings = host.settings.define({
        eventLogsVoiceEnabled: {
            type: "switch", title: "Autoriser un journal local de mon appel vocal", default: false, onChange: stop
        },
        eventLogsVoiceOpen: { type: "button", title, onPress: browse }
    });

    function account() {
        if (!active) return;
        try {
            const id = place().currentUserId;
            if (isSnowflake(id) && (foreground === undefined || foreground === id)) return id;
        } catch { }
    }

    function close() {
        const previous = view;
        view = undefined;
        pendingView = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function stop() {
        prompt = undefined;
        if (call) call.roster = undefined;
        const previous = journal;
        journal = undefined;
        previous?.peers.clear();
        if (previous) previous.entries.length = 0;
        close();
    }

    function forgetCall() {
        call = undefined;
        stop();
    }

    function selected(expected: Call) {
        if (call !== expected || settings.eventLogsVoiceEnabled !== true || account() !== expected.account) return false;
        try {
            const current = place();
            return current.currentUserId === expected.account && current.channelId === expected.channel && (current.guildId ?? null) === expected.guild;
        } catch { return false; }
    }

    function current(expected: Journal) {
        if (journal !== expected) return false;
        if (now() < expected.expires && selected(expected.call)) return true;
        stop();
        return false;
    }

    async function verify({ account, channel, guild }: Call): Promise<VerifiedCall | undefined> {
        if (guild === null) {
            const args = logScopeArgs({ accountId: account, channelId: channel, guildId: null }, true);
            if (!args) return;
            const rows = await sql<{ kind: unknown; id: unknown; globalName: unknown; username: unknown; }>(privateCallSql, ...args);
            if (!rows.length || rows.length > maxPrivateRecipients) return;
            const { kind } = rows[0];
            if ((kind !== 1 && kind !== 3) || (kind === 1 && (rows.length !== 1 || rows[0].id === account))) return;
            const recipients = new Map<string, string>();
            for (const row of rows) {
                if (row.kind !== kind || !isSnowflake(row.id) || recipients.has(row.id)) return;
                recipients.set(row.id, safeProfileName(row.globalName) ?? safeProfileName(row.username) ?? "Participant " + row.id);
            }
            recipients.delete(account);
            if (recipients.size) return { privatePeers: recipients };
            return;
        }
        const rows = await sql<{ owner: string; id: string; guild: string; type: number; }>(
            vcNarratorRoomSql, account, logCacheKey(guild, channel), channel, guild);
        const row = rows.length === 1 ? rows[0] : undefined;
        if (row?.owner === account && row.id === channel && row.guild === guild && row.type === 2) return {};
    }

    function show(expected: Journal, requestedPage = 0, query = "") {
        if (!expected.privatePeers) return render(expected, requestedPage, query);
        if (!current(expected)) return;
        const request = pendingView = {};
        void verify(expected.call).then(verified => {
            if (pendingView !== request || !current(expected)) return;
            if (!verified || !samePrivatePeers(expected.privatePeers, verified.privatePeers)) return stop();
            render(expected, requestedPage, query);
        }, () => { if (pendingView === request && current(expected)) stop(); });
    }

    async function exportEntries(expected: Journal, entries: readonly Entry[], stillShown: () => boolean) {
        if (!offer || exportInFlight || !entries.length || !stillShown()) return;
        async function verified() {
            if (!stillShown()) return false;
            const witness = await verify(expected.call);
            if (!stillShown()) return false;
            if (!witness || !samePrivatePeers(expected.privatePeers, witness.privatePeers)) {
                stop();
                return false;
            }
            return entries.every(entry => expected.entries.includes(entry));
        }
        const notify = (message: string) => { if (stillShown()) ui.toast?.(message); };
        exportInFlight = true;
        let bytes: Uint8Array | undefined;
        try {
            if (!await verified()) return notify("Les événements ont changé. Actualise le journal avant de l’exporter.");
            const choice = await ask({
                title: exportTitle,
                text: "Enregistrer les heures, les participants affichés et les changements vocaux de cette sélection dans un fichier texte local ?",
                options: ["Continuer vers l’enregistrement", "Annuler"]
            });
            if (choice !== 0) return;
            if (!await verified()) return notify("Les événements ont changé. Actualise le journal avant de l’exporter.");
            const lines = entries.map(({ at, detail, label }) => new Date(at).toISOString() + "\t" + detail + "\t" + exportField(label));
            bytes = encodeSunbirdText(lines.join("\r\n") + "\r\n", maxExportBytes);
            if (!bytes) return notify("Impossible de préparer le journal vocal à exporter.");
            const date = new Date(now()).toISOString().slice(0, 10);
            const pending = offer({ filename: `midnightcord_appel_${date}.txt`, data: bytes });
            // Sunbird copies the text before opening the native save dialog.
            bytes.fill(0);
            bytes = undefined;
            const result = await pending;
            if (result === "saved") notify("Journal vocal exporté.");
            else if (result === "exists") notify("Ce fichier existe déjà. Choisis un autre nom.");
            else if (result !== "cancelled") notify("Impossible d’enregistrer le journal avec le sélecteur Sunbird.");
        } catch { notify("Impossible d’exporter le journal vocal."); }
        finally {
            bytes?.fill(0);
            exportInFlight = false;
        }
    }

    function render(expected: Journal, requestedPage = 0, query = "") {
        if (!current(expected)) return;
        close();
        const ticket: NonNullable<typeof view> = {};
        view = ticket;
        const stillShown = () => view === ticket && current(expected);
        const filter = searchKey(query);
        const entries = expected.entries.filter(entry => !filter
            || searchKey(entry.label).includes(filter) || searchKey(entry.detail).includes(filter));
        const finalPage = Math.max(0, Math.ceil(entries.length / pageSize) - 1);
        const page = Math.min(requestedPage, finalPage);
        const sections: Section[] = entries.slice(page * pageSize, (page + 1) * pageSize).map(entry => ({
            type: "text", title: entry.detail, text: entry.label + "\n" + new Date(entry.at).toISOString()
        }));
        if (!sections.length) sections.push({ type: "text", text: query
            ? "Aucun événement ne correspond à la recherche." : "Aucun changement vocal confirmé." });
        if (ui.supportsRevocablePageInput === true) sections.push({
            type: "input", label: "Rechercher par participant ou événement", initial: query, maxLength: maxQueryLength,
            onSubmit(value) {
                if (!stillShown()) return;
                if (typeof value !== "string" || value.length > maxQueryLength || unsafeQuery.test(value)) {
                    return ui.toast?.("Saisis une recherche sur une seule ligne.");
                }
                show(expected, 0, value.trim());
            }
        });
        const go = (page: number) => { if (stillShown()) show(expected, page, query); };
        const buttons = [{ label: "Actualiser", onPress() { go(page); } }];
        if (page > 0) buttons.push({ label: "Plus récents", onPress() { go(page - 1); } });
        if (page < finalPage) buttons.push({ label: "Plus anciens", onPress() { go(page + 1); } });
        if (query) buttons.push({ label: "Effacer la recherche", onPress() { if (stillShown()) show(expected); } });
        if (offer && entries.length) buttons.push({ label: exportTitle, onPress() { void exportEntries(expected, entries, stillShown); } });
        buttons.push({ label: "Arrêter et effacer", onPress() { if (stillShown()) stop(); } });
        sections.push({ type: "buttons", buttons });
        try {
            const shown = open({ title, sections, onClose() {
                if (view === ticket) {
                    view = undefined;
                    pendingView = undefined;
                }
            } });
            if (stillShown()) ticket.page = shown;
            else shown.revoke();
        } catch { if (view === ticket) view = undefined; }
    }

    async function watch(expected: Journal) {
        let nextPrivateCheck = now() + privateScopeCheckInterval;
        try {
            while (current(expected)) {
                await sleep(Math.min(1_000, Math.max(1, expected.expires - now())));
                if (!expected.privatePeers || !view || now() < nextPrivateCheck || !current(expected)) continue;
                const verified = await verify(expected.call);
                if (!current(expected)) return;
                if (!verified || !samePrivatePeers(expected.privatePeers, verified.privatePeers)) return stop();
                nextPrivateCheck = now() + privateScopeCheckInterval;
            }
        } catch { if (journal === expected) stop(); }
    }

    async function start(expected: Call) {
        if (journal && current(journal)) return show(journal);
        if (prompt) return;
        const ticket = prompt = {};
        const stillSelected = () => prompt === ticket && selected(expected);
        try {
            const witness = await verify(expected);
            if (!witness || !stillSelected()) return;
            const room = witness.privatePeers ? "cet appel privé" : "ce salon vocal";
            const choice = await ask({
                title, text: `Garder en mémoire pendant 30 minutes les changements confirmés de ${room} ? Le journal s’efface si tu quittes cet appel ou changes de salon affiché ou de compte.`,
                options: ["Démarrer pour cet appel", "Annuler"]
            });
            if (choice !== 0 || !stillSelected()) return;
            const verified = await verify(expected);
            if (!verified || !samePrivatePeers(witness.privatePeers, verified.privatePeers) || !stillSelected()) return;
            const started = now();
            if (!Number.isFinite(started)) return;
            const next: Journal = { call: expected, expires: started + lifetime, privatePeers: verified.privatePeers, peers: new Map(), entries: [] };
            seedPeers(next);
            journal = next;
            render(next);
            void watch(next);
        } catch { }
        finally { if (prompt === ticket) prompt = undefined; }
    }

    function browse() {
        if (call && selected(call)) void start(call);
        else ui.toast?.("Active ce journal, rejoins un appel et affiche son salon ou sa conversation dans Discord.");
    }

    function add(expected: Journal, label: string, detail: string) {
        const at = now();
        if (!Number.isFinite(at)) return;
        expected.entries.unshift({ label, detail, at });
        expected.entries.length = Math.min(expected.entries.length, maxEntries);
    }

    function differences(expected: Journal, label: string, before: Voice["flags"], after: Voice["flags"]) {
        for (const field of fieldNames) {
            const value = after[field];
            if (typeof before[field] === "boolean" && typeof value === "boolean" && value !== before[field])
                add(expected, label, fields[field][value ? 1 : 0]);
        }
    }

    function own(state: Voice, batch: boolean) {
        if (!state.session || !state.channel) { forgetCall(); return; }
        if (call?.account !== state.id || call.guild !== state.guild || call.channel !== state.channel
            || call.voice.session !== state.session) {
            forgetCall();
            call = { account: state.id, guild: state.guild, channel: state.channel, voice: state };
            return;
        }
        const before = call.voice;
        call.voice = state;
        if (!batch && journal && current(journal)) differences(journal, "Toi", before.flags, state.flags);
    }

    function seedPeers(expected: Journal) {
        for (const [id, session] of expected.call.roster ?? []) {
            const label = expected.privatePeers?.get(id);
            if (expected.privatePeers && !label) {
                expected.call.roster?.delete(id);
                continue;
            }
            expected.peers.set(id, { inside: true, session, label, flags: {} });
        }
    }

    function trackRoster(scope: Call, state: Voice): boolean {
        const { roster } = scope;
        if (!roster || state.guild !== scope.guild) return false;
        const previous = roster.get(state.id);
        if (state.channel !== scope.channel) {
            if (previous === state.session) roster.delete(state.id);
            else if (previous !== undefined) scope.roster = undefined;
            return false;
        }
        if (!state.session || (previous === undefined && roster.size >= maxPeers)) {
            scope.roster = undefined;
            return false;
        }
        roster.set(state.id, state.session);
        return previous === undefined;
    }

    function peer(expected: Journal, state: Voice, batch: boolean, firstArrival = false) {
        if (state.guild !== expected.call.guild) return;
        const { id, channel, session, flags } = state;
        const privateName = expected.privatePeers?.get(id);
        if (expected.privatePeers && (!privateName || !session)) return;
        const before = expected.peers.get(id);
        const inside = channel === expected.call.channel;
        if (!before) {
            if (inside && expected.peers.size < maxPeers) {
                const label = privateName ?? state.label;
                expected.peers.set(id, { inside, session, label, flags });
                if (!batch && firstArrival) add(expected, label ?? "Participant " + id, privateName ? "A rejoint l’appel" : "A rejoint le salon vocal");
            }
            return;
        }
        const sameSession = session !== undefined && session === before.session;
        if (!inside && (!before.inside || !sameSession)) return;
        const label = privateName ?? (inside ? state.label : undefined) ?? before.label ?? "Participant " + id;
        expected.peers.set(id, { inside, session: inside ? session : undefined, label, flags: inside ? flags : {} });
        if (batch) return;
        if (inside && !before.inside) add(expected, label, privateName ? "A rejoint l’appel" : "A rejoint le salon vocal");
        else if (!inside) add(expected, label, privateName ? "A quitté l’appel" : channel ? "A changé de salon vocal" : "A quitté le salon vocal");
        else if (sameSession) differences(expected, label, before.flags, flags);
    }

    function observe(states: Voice[], batch: boolean) {
        const id = account();
        if (!id || ready?.account !== id) { forgetCall(); return; }
        const unique = new Map<string, Voice | null>();
        for (const state of states) unique.set(state.id, unique.has(state.id) ? null : state);
        const self = unique.get(id);
        if (self === null) { forgetCall(); return; }
        if (self) own(self, batch);
        const expected = journal;
        if (expected && !current(expected)) return;
        const scope = call;
        if (!scope || (!expected && (!scope.roster || !selected(scope)))) {
            if (scope) scope.roster = undefined;
            return;
        }
        if ([...unique.values()].some(state => state === null)) scope.roster = undefined;
        for (const state of unique.values()) {
            if (!state || state.id === id || (expected?.privatePeers && !expected.privatePeers.has(state.id))) continue;
            const firstArrival = trackRoster(scope, state);
            if (expected) peer(expected, state, batch, firstArrival);
        }
    }

    function seedRoster(states: Voice[], self: Voice) {
        const scope = call;
        if (!scope || self.id !== scope.account || self.guild !== scope.guild || self.channel !== scope.channel
            || self.session !== scope.voice.session || !selected(scope)) return;
        const expected = journal;
        const roster = new Map<string, string>();
        const seen = new Set<string>();
        for (const state of states) {
            if (seen.has(state.id) || state.guild !== scope.guild || state.channel !== scope.channel || !state.session) {
                scope.roster = undefined;
                return;
            }
            seen.add(state.id);
            if (state.id !== scope.account && (!expected?.privatePeers || expected.privatePeers.has(state.id))) {
                roster.set(state.id, state.session);
            }
        }
        if (roster.size > maxPeers) {
            scope.roster = undefined;
            return;
        }
        scope.roster = roster;
        if (!expected || !current(expected)) return;
        expected.peers.clear();
        for (const state of states) if (state.id !== scope.account) peer(expected, state, true);
    }

    function invalidateRoster(raw: unknown) {
        const scope = call;
        if (!scope?.roster) return;
        const row = record(raw);
        const id = row?.user_id;
        if (row?.channel_id === scope.channel
            || ((row?.guild_id ?? null) === scope.guild
                && ((isSnowflake(id) && scope.roster.has(id)) || !isSnowflake(row?.channel_id)))) scope.roster = undefined;
    }

    host.on(gateway.ready, (data, ok) => {
        const id = account();
        const state = record(data);
        if (ok !== true || !id || record(state?.user)?.id !== id || !sessionId(state?.session_id)) return;
        if (ready?.account !== id || ready.session !== state.session_id) forgetCall();
        ready = { account: id, session: state.session_id };
    });
    host.on(gateway.voiceStateUpdate, (data, ok) => {
        if (ok !== true) return;
        const state = voice(data);
        if (state) observe([state], false);
        else invalidateRoster(data);
    });
    if (gateway.voiceStateUpdateBatch != null) host.on(gateway.voiceStateUpdateBatch, (data, ok) => {
        if (ok !== true) return;
        const envelope = record(data);
        const rows = Array.isArray(data) ? data : envelope?.voice_states;
        if (!Array.isArray(rows) || rows.length > 128) {
            if (call && (envelope?.guild_id == null || envelope.guild_id === call.guild)) call.roster = undefined;
            return;
        }
        const states: Voice[] = [];
        for (const row of rows) {
            const state = voice(row);
            if (state && (envelope?.guild_id == null || state.guild === envelope.guild_id)) states.push(state);
            else invalidateRoster(row);
        }
        observe(states, true);
    });
    if (gateway.callCreate != null) host.on(gateway.callCreate, (data, ok) => {
        const event = record(data);
        const channel = event?.channel_id;
        const rows = event?.voice_states;
        if (ok !== true || !isSnowflake(channel) || event?.guild_id != null) return;
        const invalidate = () => { if (call?.guild === null && call.channel === channel) call.roster = undefined; };
        if (!Array.isArray(rows) || rows.length < 1 || rows.length > maxPrivateRecipients + 1) return invalidate();
        try {
            const current = place();
            if (current.guildId != null || current.channelId !== channel || !isSnowflake(current.currentUserId)) return;
            const states = rows.map(voice);
            if (states.some(row => !row || row.guild !== null || row.channel !== channel || !row.session)) return invalidate();
            const confirmed = states.filter(row => row !== undefined);
            const self = confirmed.find(row => row.id === current.currentUserId);
            if (!self) return invalidate();
            observe(confirmed, true);
            seedRoster(confirmed, self);
        } catch { }
    });
    if (gateway.guildCreate != null) host.on(gateway.guildCreate, (data, ok) => {
        const event = record(data);
        if (ok !== true || !event || !isSnowflake(event.id) || settings.eventLogsVoiceEnabled !== true) return;
        const guild = event.id;
        try {
            const current = place();
            if (current.guildId !== guild || !isSnowflake(current.channelId) || !isSnowflake(current.currentUserId)) return;
            const rows = event.voice_states;
            const invalidate = () => { if (call?.guild === guild && call.channel === current.channelId) call.roster = undefined; };
            if ((event.unavailable != null && event.unavailable !== false) || !Array.isArray(rows) || rows.length > maxGuildSnapshot) return invalidate();
            const states: Voice[] = [];
            const seen = new Set<string>();
            for (const raw of rows) {
                const row = record(raw);
                if (!row || !isSnowflake(row.user_id) || !isSnowflake(row.channel_id)
                    || seen.has(row.user_id) || (row.guild_id != null && row.guild_id !== guild)) return invalidate();
                seen.add(row.user_id);
                if (row.channel_id !== current.channelId) continue;
                const state = voice({ ...row, guild_id: guild });
                if (!state?.session) return invalidate();
                states.push(state);
            }
            const self = states.find(state => state.id === current.currentUserId);
            if (!self) return invalidate();
            observe(states, true);
            seedRoster(states, self);
        } catch { }
    });
    for (const signal of new Set([gateway.channelUpdate, gateway.channelDelete, gateway.guildDelete])) {
        if (signal == null) continue;
        host.on(signal, (data, ok) => {
            const id = record(data)?.id;
            if (ok === true && call && id === (signal === gateway.guildDelete ? call.guild : call.channel)) forgetCall();
        });
    }
    for (const signal of new Set([gateway.channelRecipientAdd, gateway.channelRecipientRemove, gateway.callDelete])) {
        if (signal == null) continue;
        host.on(signal, (data, ok) => {
            const update = record(data);
            if (ok === true && call?.guild === null && update?.guild_id == null && update?.channel_id === call.channel) forgetCall();
        });
    }
    const timeline: EventTimelineSource = async accountId => {
        const expected = journal;
        if (!expected || expected.call.account !== accountId || !current(expected)) return;
        return makeEventTimelineSnapshot("voice", [...expected.entries],
            entry => ({ at: entry.at, title: entry.detail, detail: entry.label }),
            () => current(expected), entry => expected.entries.includes(entry),
            async entries => {
                const witness = await verify(expected.call);
                if (witness && samePrivatePeers(expected.privatePeers, witness.privatePeers)) return entries;
            }, { guildId: expected.call.guild });
    };

    host.onAccountSwitch(id => {
        foreground = isSnowflake(id) ? id : null;
        ready = undefined;
        forgetCall();
    });
    host.onUnload(() => {
        active = false;
        ready = undefined;
        forgetCall();
    });
    return {
        title, description: "Affiche les changements confirmés des participants de ton appel vocal pendant une session locale.",
        timeline, buttons: [{ label: title, onPress: browse }]
    };
}
