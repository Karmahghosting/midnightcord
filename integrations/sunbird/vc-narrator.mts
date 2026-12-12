/*
 * Midnightcord port of VcNarrator by Vendicated and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey } from "./message-log-cache-scope.mts";

type Library = { url: string; sha256: string; };
type Name = { username: string; display: string; nickname: string; };
type Voice = {
    user: string; guild?: string; channel: string | null; session?: string;
    mute?: boolean; deaf?: boolean; name?: Name;
};
type PhraseKind = "join" | "leave" | "move" | "mute" | "unmute" | "deafen" | "undeafen";
type SettingsValue = boolean | number | string | undefined;
type Setting = {
    title: string; description?: string; onChange?(): void;
} & ({ type: "switch"; default: boolean; }
    | { type: "number"; default: number; }
    | { type: "text"; default: string; }
    | { type: "button"; onPress(): void; });
type Room = {
    account: string; guild: string; channel: string; verified: boolean; title?: string;
    self: Voice; peers: Map<string, Voice>; arrival: "join" | "move"; speechError?: true;
};
type Job = { account: string; room?: Room; text: string; };
type VoiceOption = { key: string; label: string; };

interface Host {
    platform?: string;
    settings: { define(schema: Record<string, Setting>): Record<string, SettingsValue>; };
    storage: { get(key: string): unknown; set(key: string, value: string): void; };
    ui?: {
        currentPlace?(): { currentUserId?: string | null; };
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        toast?(message: string): void;
    };
    stores?: { sql?(sql: string, ...args: string[]): Promise<Record<string, unknown>[]>; };
    native?: {
        load?(url: string, hash: string): Promise<number>;
        call?(id: number, entry: string, argument?: string): string | undefined;
    };
    gateway?: { ready?: unknown; voiceStateUpdate?: unknown; voiceStateUpdateBatch?: unknown; };
    on?(signal: unknown, handler: (data: unknown, ok: boolean) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    sleep?(milliseconds: number): Promise<void>;
}

const title = "Narrateur vocal";
export const vcNarratorRoomSql = `
WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), channel AS (
    SELECT ${logCacheDocument} AS doc FROM channels WHERE k = ?2
)
SELECT JSON_EXTRACT(owner.doc, '$.id') AS owner, JSON_EXTRACT(channel.doc, '$.id') AS id,
    ?4 AS guild, JSON_EXTRACT(channel.doc, '$.type') AS type,
    CASE WHEN JSON_TYPE(channel.doc, '$.name') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(channel.doc, '$.name') AS BLOB)) <= 400
        THEN JSON_EXTRACT(channel.doc, '$.name') END AS name
FROM owner CROSS JOIN channel
WHERE JSON_TYPE(owner.doc, '$.id') = 'text' AND JSON_EXTRACT(owner.doc, '$.id') = ?1
    AND JSON_TYPE(channel.doc, '$.id') = 'text' AND JSON_EXTRACT(channel.doc, '$.id') = ?3
    AND (JSON_EXTRACT(channel.doc, '$.guild_id') IS NULL OR JSON_EXTRACT(channel.doc, '$.guild_id') = ?4)
    AND JSON_TYPE(channel.doc, '$.type') = 'integer' AND JSON_EXTRACT(channel.doc, '$.type') = 2
    AND COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'false') IN ('null', 'false')
    AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & 131072) = 0))
LIMIT 1`;
const examples = {
    join: ["Arrivées", "{{USER}} a rejoint l’appel"],
    leave: ["Départs", "{{USER}} a quitté l’appel"],
    move: ["Déplacements", "{{USER}} a changé de salon"],
    mute: ["Couper mon micro", "Micro coupé dans {{CHANNEL}}"],
    unmute: ["Rétablir mon micro", "Micro rétabli dans {{CHANNEL}}"],
    deafen: ["Couper mon son", "Son coupé dans {{CHANNEL}}"],
    undeafen: ["Rétablir mon son", "Son rétabli dans {{CHANNEL}}"]
} satisfies Record<PhraseKind, [string, string]>;
const voiceKey = /^(?:default|[a-f0-9]{16})(?![\s\S])/;
const urlLike = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b[^\s.]+\.(?:com|net|org|fr|gg|app)\b)/iu;
const maxPeers = 64;
const maxQueue = 6;
const validId = (id: unknown): id is string => typeof id === "string" && /^[1-9]\d{16,19}(?![\s\S])/.test(id);

function object(data: unknown): Record<string, unknown> | undefined {
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
}

function words(data: unknown, max: number, latin = false) {
    if (typeof data !== "string" || data.length > 1024) return "";
    const text = data.normalize("NFKC");
    if (urlLike.test(text)) return "";
    const clean = latin ? /[^\p{Script=Latin}\p{N} '\u2019_!?,-]/gu : /[^\p{L}\p{N} '\u2019_!?,-]/gu;
    return text.replace(clean, " ").replace(/\s+/gu, " ").trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, "");
}

function nameFor(id: string, userValue: unknown, memberValue?: unknown): Name | undefined {
    const user = object(userValue);
    const member = object(memberValue);
    if (user?.id !== id) return;
    const username = words(user.username, 40);
    if (!username) return;
    const display = words(user.global_name, 40) || username;
    return { username, display, nickname: words(member?.nick, 40) || display };
}

function eventVoice(data: unknown): Voice | undefined {
    const row = object(data);
    if (!row || !validId(row.user_id) || (row.channel_id !== null && !validId(row.channel_id))
        || (row.guild_id != null && !validId(row.guild_id))) return;
    return {
        user: row.user_id, channel: row.channel_id, guild: row.guild_id ?? undefined,
        session: typeof row.session_id === "string" && row.session_id.length <= 128 ? row.session_id : undefined,
        mute: typeof row.self_mute === "boolean" ? row.self_mute : undefined,
        deaf: typeof row.self_deaf === "boolean" ? row.self_deaf : undefined,
        name: nameFor(row.user_id, object(row.member)?.user, row.member)
    };
}

function voiceOptions(raw: string | undefined): VoiceOption[] | undefined {
    if (!raw || raw.length > 16_384) return;
    try {
        const list: unknown = JSON.parse(raw);
        if (!Array.isArray(list) || list.length > 48) return;
        return list.flatMap(value => {
            const row = object(value);
            return typeof row?.key === "string" && voiceKey.test(row.key) && row.key !== "default"
                && typeof row.label === "string" && row.label.length <= 200 && row.label.trim()
                ? [{ key: row.key, label: row.label }] : [];
        });
    } catch { }
}

export function registerVcNarrator(host: Host, library: Library | null | undefined) {
    const { native, ui, stores, gateway } = host;
    if (host.platform !== "windows" || !library
        || !/^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-native-vc-narrator-x64\.dll(?![\s\S])/i.test(library.url)
        || !/^[a-f0-9]{64}(?![\s\S])/.test(library.sha256)
        || typeof native?.load !== "function" || typeof native.call !== "function" || typeof ui?.choose !== "function"
        || typeof ui.currentPlace !== "function" || typeof stores?.sql !== "function" || typeof host.sleep !== "function"
        || !gateway?.ready || !gateway.voiceStateUpdate || typeof host.on !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;

    const choose = ui.choose.bind(ui);
    const sql = stores.sql.bind(stores);
    const call = native.call.bind(native);
    const load = native.load.bind(native);
    const sleep = host.sleep.bind(host);
    const { url, sha256 } = library;
    let active = true;
    let observed: string | null | undefined;
    let ready: { account: string; session: string; name?: Name; } | undefined;
    let room: Room | undefined;
    let libraryId: number | undefined;
    let loading: Promise<number> | undefined;
    let loadUnavailable = false;
    let chooser: object | undefined;
    let queue: { jobs: Job[]; running: boolean; } = { jobs: [], running: false };

    const fields: Record<string, Setting> = {
        vcNarratorEnabled: {
            type: "switch", default: false, title: "Annoncer les événements de mon appel vocal",
            description: "Le narrateur identifie ta session à la connexion de Discord. Si tu viens d’activer le paquet Sunbird, reconnecte ton compte avant ton appel.",
            onChange() { loadUnavailable = false; resetRoom(); }
        },
        vcNarratorVolume: { type: "number", default: 1, title: "Volume de la narration (0 à 1)", onChange: cancelSpeech },
        vcNarratorRate: { type: "number", default: 1, title: "Vitesse de la narration (0,1 à 10)", onChange: cancelSpeech },
        vcNarratorSayOwnName: { type: "switch", default: false, title: "Prononcer mon nom", onChange: cancelSpeech },
        vcNarratorLatinOnly: { type: "switch", default: false, title: "Garder les lettres latines dans les noms", onChange: cancelSpeech },
        vcNarratorVoice: { type: "button", title: "Choisir une voix Windows", onPress: () => { void pickVoice(); } },
        vcNarratorSample: { type: "button", title: "Écouter un exemple de narration", onPress: sample }
    };
    for (const [kind, [label, defaults]] of Object.entries(examples)) {
        fields[kind + "Message"] = { type: "text", default: defaults, title: label + " · texte à annoncer", onChange: cancelSpeech };
    }
    const settings = host.settings.define(fields);

    function account() {
        try {
            const id = ui?.currentPlace?.().currentUserId;
            if (active && validId(id) && (observed === undefined || observed === id)) return id;
        } catch { }
    }

    function notice(message: string) { try { ui?.toast?.(message); } catch { } }

    function cancelSpeech() {
        queue = { jobs: [], running: false };
        if (libraryId !== undefined) try { call(libraryId, "midnightcord_narrator_stop"); } catch { }
    }

    function resetRoom() {
        room = undefined;
        cancelSpeech();
    }

    function getLibrary(retry = false) {
        if (retry) loadUnavailable = false;
        if (libraryId !== undefined) return Promise.resolve(libraryId);
        if (loadUnavailable) return Promise.reject(new Error());
        return loading ??= load(url, sha256).then(id => {
            if (!Number.isSafeInteger(id) || id < 0) throw new Error();
            if (active) libraryId = id;
            return id;
        }).catch(error => { loadUnavailable = true; throw error; }).finally(() => { loading = undefined; });
    }

    function current(job: Job) {
        return account() === job.account && (!job.room
            || (room === job.room && room.verified && settings.vcNarratorEnabled === true));
    }

    function voiceFor(owner: string) {
        const key = host.storage.get("voice:" + owner);
        return typeof key === "string" && voiceKey.test(key) ? key : "default";
    }

    function quantity(option: SettingsValue, min: number, max: number) {
        return typeof option === "number" && Number.isFinite(option)
            ? Math.min(max, Math.max(min, option)) : 1;
    }

    async function pump(local: typeof queue) {
        try {
            while (queue === local && local.jobs.length) {
                const job = local.jobs.shift()!;
                if (!current(job)) continue;
                const volume = Math.round(quantity(settings.vcNarratorVolume, 0, 1) * 100);
                if (volume === 0) continue;
                const speed = quantity(settings.vcNarratorRate, 0.1, 10);
                const rate = Math.round(Math.log2(speed) * 3);
                const id = await getLibrary();
                if (queue !== local || !current(job)) continue;
                const argument = JSON.stringify({ text: job.text, voice: voiceFor(job.account), rate, volume });
                for (let attempt = 0; attempt < 20 && queue === local && current(job); attempt++) {
                    const status = call(id, "midnightcord_narrator_speak", argument);
                    if (status === "busy") {
                        await sleep(150);
                        continue;
                    }
                    if (status !== "spoken" && (!job.room || !job.room.speechError)) {
                        if (job.room) job.room.speechError = true;
                        notice("Impossible de lancer la voix Windows choisie.");
                    }
                    break;
                }
            }
        } catch {
            if (queue === local && active) notice("La synthèse vocale Windows est indisponible.");
            local.jobs.length = 0;
        } finally {
            local.running = false;
        }
    }

    function enqueue(job: Job) {
        if (!current(job) || loadUnavailable || queue.jobs.length >= maxQueue) return;
        queue.jobs.push(job);
        if (queue.running) return;
        queue.running = true;
        void pump(queue);
    }

    function announce(scope: Room, event: PhraseKind, name: Name | undefined, self = false) {
        if (room !== scope || !scope.verified) return;
        const template = settings[event + "Message"];
        if (typeof template !== "string" || !template.trim()) return;
        const lat = settings.vcNarratorLatinOnly === true;
        const sayName = !self || settings.vcNarratorSayOwnName === true;
        if (sayName && !name) return;
        const tokens = {
            USER: sayName ? words(name?.username, 40, lat) : "",
            DISPLAY_NAME: sayName ? words(name?.display, 40, lat) : "",
            NICKNAME: sayName ? words(name?.nickname, 40, lat) : "",
            CHANNEL: words(scope.title, 64, lat) || "salon vocal"
        };
        const fallback = self && !sayName && template === examples[event][1]
            ? (event === "join" ? "Tu as rejoint l’appel" : event === "move" ? "Tu as changé de salon" : undefined) : undefined;
        const sentence = words(fallback ?? template.replace(/\{\{(USER|DISPLAY_NAME|NICKNAME|CHANNEL)\}\}/g,
            (_match, field: keyof typeof tokens) => tokens[field]), 180);
        if (sentence) enqueue({ account: scope.account, room: scope, text: sentence });
    }

    function soundForSelf(scope: Room, before: Voice, next: Voice) {
        if (typeof before.deaf === "boolean" && typeof next.deaf === "boolean" && before.deaf !== next.deaf) {
            announce(scope, next.deaf ? "deafen" : "undeafen", ready?.name, true);
        } else if (typeof before.mute === "boolean" && typeof next.mute === "boolean" && before.mute !== next.mute) {
            announce(scope, next.mute ? "mute" : "unmute", ready?.name, true);
        }
    }

    async function verifyRoom(scope: Room) {
        try {
            const rows = await sql(vcNarratorRoomSql, scope.account, logCacheKey(scope.guild, scope.channel), scope.channel, scope.guild);
            if (room !== scope || account() !== scope.account || settings.vcNarratorEnabled !== true) return;
            const channel = rows.length === 1 ? rows[0] : undefined;
            if (channel?.owner !== scope.account || channel.id !== scope.channel || channel.guild !== scope.guild || channel.type !== 2) {
                resetRoom();
                return;
            }
            scope.title = words(channel.name, 64);
            scope.verified = true;
            announce(scope, scope.arrival, ready?.name, true);
        } catch {
            if (room === scope) resetRoom();
        }
    }

    function ownVoice(owner: string, row: Voice) {
        if (ready?.account !== owner || row.session !== ready.session) return;
        const same = room?.account === owner && room.channel === row.channel && room.guild === row.guild;
        if (same && room) {
            soundForSelf(room, room.self, row);
            room.self = row;
            return;
        }
        const arrival = room?.verified ? "move" : "join";
        resetRoom();
        if (!row.guild || !row.channel) return;
        const scope: Room = room = {
            account: owner, guild: row.guild, channel: row.channel,
            verified: false, self: row, peers: new Map(), arrival
        };
        void verifyRoom(scope);
    }

    function peerVoice(scope: Room, row: Voice, initial: boolean) {
        if (row.guild !== scope.guild) return;
        const before = scope.peers.get(row.user);
        const inside = row.channel === scope.channel;
        if (inside) {
            if (!before && scope.peers.size >= maxPeers) return;
            scope.peers.set(row.user, { ...row, name: row.name ?? before?.name });
            if (!initial && !before) announce(scope, "join", row.name);
        } else if (before) {
            scope.peers.delete(row.user);
            announce(scope, row.channel ? "move" : "leave", row.name ?? before.name);
        }
    }

    function observe(rows: Voice[], batch: boolean) {
        const owner = account();
        if (!owner || settings.vcNarratorEnabled !== true || ready?.account !== owner) {
            if (room) resetRoom();
            return;
        }
        const original = room;
        const own = rows.filter(row => row.user === owner);
        if (own.length > 1) {
            resetRoom();
            return;
        }
        if (own[0]) ownVoice(owner, own[0]);
        const scope = room;
        if (!scope) return;
        const initial = batch && original !== scope;
        for (const row of rows) if (row.user !== owner) peerVoice(scope, row, initial);
    }

    async function pickVoice() {
        const owner = account();
        if (!owner || chooser) return;
        const ticket = chooser = {};
        const currentPicker = () => chooser === ticket && account() === owner;
        try {
            const id = await getLibrary(true);
            if (!currentPicker()) return;
            const voices = voiceOptions(call(id, "midnightcord_narrator_voices"));
            if (!voices?.length) { notice("Aucune voix locale Microsoft compatible trouvée."); return; }
            const list: VoiceOption[] = [{key: "default", label: "Voix Windows par défaut"}, ...voices];
            let page = 0;
            while (currentPicker()) {
                const rows = list.slice(page * 8, page * 8 + 8);
                const choices = rows.map(row => ({ title: row.label, value: row.key }));
                if (page > 0) choices.push({ title: "Voix précédentes", value: "previous" });
                if ((page + 1) * 8 < list.length) choices.push({ title: "Autres voix", value: "next" });
                const index = await choose({ title, options: choices.map(choice => choice.title) });
                if (!currentPicker() || !choices[index]) return;
                const { value } = choices[index];
                if (value === "next") { page++; continue; }
                if (value === "previous") { page--; continue; }
                host.storage.set("voice:" + owner, value);
                cancelSpeech();
                notice("Voix Windows enregistrée.");
                return;
            }
        } catch {
            if (currentPicker()) notice("Impossible de lire les voix Windows.");
        } finally {
            if (chooser === ticket) chooser = undefined;
        }
    }

    function sample() {
        const owner = account();
        if (owner) {
            loadUnavailable = false;
            enqueue({ account: owner, text: "Ceci est un exemple de narration de Midnightcord" });
        }
    }

    host.on(gateway.ready, (data, ok) => {
        if (ok !== true) return;
        const owner = account();
        const value = object(data);
        if (!owner || object(value?.user)?.id !== owner || typeof value?.session_id !== "string"
            || !value.session_id.length || value.session_id.length > 128) return;
        const old = ready;
        ready = { account: owner, session: value.session_id, name: nameFor(owner, value.user) };
        if (old?.session !== ready.session || old?.account !== owner) resetRoom();
    });
    host.on(gateway.voiceStateUpdate, (data, ok) => {
        if (ok !== true || settings.vcNarratorEnabled !== true) return;
        const value = eventVoice(data);
        if (value) observe([value], false);
    });
    if (gateway.voiceStateUpdateBatch) host.on(gateway.voiceStateUpdateBatch, (data, ok) => {
        if (ok !== true || settings.vcNarratorEnabled !== true) return;
        const values = Array.isArray(data) ? data : object(data)?.voice_states;
        if (Array.isArray(values) && values.length <= 128) observe(values.map(eventVoice).filter(value => value !== undefined), true);
    });
    host.onAccountSwitch(id => {
        observed = validId(id) ? id : null;
        ready = undefined;
        chooser = undefined;
        resetRoom();
    });
    host.onUnload(() => {
        active = false;
        observed = null;
        ready = undefined;
        chooser = undefined;
        resetRoom();
    });
}
