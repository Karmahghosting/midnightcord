/* Midnightcord port of the EventLogs shared voice journal. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheKey, logScopeArgs, verifiedPrivateLogChannel, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";
import { vcNarratorRoomSql } from "./vc-narrator.mts";

type Settings = {
    eventLogsVoiceEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    eventLogsVoiceOpen: { type: "button"; title: string; onPress(): void; };
};
type Section = { type: "text"; title?: string; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };
type Page = { revoke(): void; };
type Signals = Partial<Record<"ready" | "voiceStateUpdate" | "voiceStateUpdateBatch" | "channelUpdate"
    | "channelDelete" | "channelRecipientAdd" | "channelRecipientRemove" | "callCreate" | "callDelete" | "guildDelete", unknown>>;
interface Host {
    gateway?: Signals;
    on?(signal: unknown, handler: (data: unknown, ok: boolean) => void): void;
    settings: { define(schema: Settings): { readonly eventLogsVoiceEnabled: boolean; }; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        showSheet?(sheet: { title: string; text: string; options: string[]; }): Promise<number>;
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
type Call = { account: string; guild: string | null; channel: string; voice: Voice; };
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
const maxPrivateRecipients = 32;
const privateScopeCheckInterval = 5_000;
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
    const sleep = host.sleep.bind(host);
    let active = true;
    let foreground: string | null | undefined;
    let ready: { account: string; session: string; } | undefined;
    let call: Call | undefined;
    let journal: Journal | undefined;
    let prompt: object | undefined;
    let view: { page?: Page; } | undefined;
    let pendingView: object | undefined;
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

    function show(expected: Journal, requestedPage = 0) {
        if (!expected.privatePeers) return render(expected, requestedPage);
        if (!current(expected)) return;
        const request = pendingView = {};
        void verify(expected.call).then(verified => {
            if (pendingView !== request || !current(expected)) return;
            if (!verified || !samePrivatePeers(expected.privatePeers, verified.privatePeers)) return stop();
            render(expected, requestedPage);
        }, () => { if (pendingView === request && current(expected)) stop(); });
    }

    function render(expected: Journal, requestedPage = 0) {
        if (!current(expected)) return;
        close();
        const ticket: NonNullable<typeof view> = {};
        view = ticket;
        const stillShown = () => view === ticket && current(expected);
        const finalPage = Math.max(0, Math.ceil(expected.entries.length / pageSize) - 1);
        const page = Math.min(requestedPage, finalPage);
        const sections: Section[] = expected.entries.slice(page * pageSize, (page + 1) * pageSize).map(entry => ({
            type: "text", title: entry.detail, text: entry.label + "\n" + new Date(entry.at).toISOString()
        }));
        if (!sections.length) sections.push({ type: "text", text: "Aucun changement vocal confirmé." });
        const go = (page: number) => { if (stillShown()) show(expected, page); };
        const buttons = [{ label: "Actualiser", onPress() { go(page); } }];
        if (page > 0) buttons.push({ label: "Plus récents", onPress() { go(page - 1); } });
        if (page < finalPage) buttons.push({ label: "Plus anciens", onPress() { go(page + 1); } });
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

    function peer(expected: Journal, state: Voice, batch: boolean) {
        if (state.guild !== expected.call.guild) return;
        const { id, channel, session, flags } = state;
        const privateName = expected.privatePeers?.get(id);
        if (expected.privatePeers && (!privateName || !session)) return;
        const before = expected.peers.get(id);
        const inside = channel === expected.call.channel;
        if (!before) {
            if (inside && expected.peers.size < maxPeers) expected.peers.set(id, { inside, session, label: privateName ?? state.label, flags });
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
        if (!expected || !current(expected)) return;
        for (const state of unique.values()) if (state && state.id !== id) peer(expected, state, batch);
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
    });
    if (gateway.voiceStateUpdateBatch != null) host.on(gateway.voiceStateUpdateBatch, (data, ok) => {
        if (ok !== true) return;
        const envelope = record(data);
        const rows = Array.isArray(data) ? data : envelope?.voice_states;
        if (Array.isArray(rows) && rows.length <= 128) {
            observe(rows.map(voice).filter((row): row is Voice => row !== undefined && (envelope?.guild_id == null || row.guild !== null)), true);
        }
    });
    if (gateway.callCreate != null) host.on(gateway.callCreate, (data, ok) => {
        const event = record(data);
        const channel = event?.channel_id;
        const rows = event?.voice_states;
        if (ok !== true || !isSnowflake(channel) || event?.guild_id != null
            || !Array.isArray(rows) || rows.length < 1 || rows.length > maxPrivateRecipients + 1) return;
        try {
            const current = place();
            if (current.guildId != null || current.channelId !== channel || !isSnowflake(current.currentUserId)) return;
            const states = rows.map(voice);
            if (states.some(row => !row || row.guild !== null || row.channel !== channel || !row.session)) return;
            const confirmed = states.filter(row => row !== undefined);
            if (confirmed.some(row => row.id === current.currentUserId)) observe(confirmed, true);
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
        buttons: [{ label: title, onPress: browse }]
    };
}
