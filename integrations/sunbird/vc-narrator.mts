/*
 * Midnightcord port of VcNarrator by Vendicated and contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { bindNativeLibrary, type NativeLibrary, type NativeLibraryLoader } from "./native-library.mts";
import { sunbirdAccountLocation } from "./command-account.mts";
import { logCacheDocument, logCacheKey, logScopeArgs, verifiedPrivateLogChannel, verifiedVoiceOrStageLogChannel } from "./message-log-cache-scope.mts";
import {
    cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, effectiveCachedPermissions, type CachedChannelPermissions
} from "./message-logger-library-cache.mts";
import { isPortableNarratorStateCooldownMs } from "./portable-settings.mjs";

type Name = { username: string; display: string; nickname: string; };
type Voice = {
    user: string; guild: string | null; channel: string | null; session?: string;
    suppressed?: boolean;
    mute?: boolean; deaf?: boolean; effectiveMute?: boolean; effectiveDeaf?: boolean; stream?: boolean;
    name?: Name;
};
type PhraseKind = "join" | "leave" | "move" | "mute" | "unmute" | "deafen" | "undeafen";
type StateField = "effectiveMute" | "effectiveDeaf" | "stream";
type StateNotice = { user: string; session: string; field: StateField; value: boolean; time: number; };
type SettingsValue = boolean | number | string | undefined;
type AnnouncementPreferences = Partial<Record<"announceOthersMute" | "announceOthersDeafen" | "announceOthersStream" | "announceSelfStream", boolean>> & {
    stateChangeCooldownMs?: number;
};
type Setting = {
    title: string; description?: string; onChange?(): void;
} & ({ type: "switch"; default: boolean; }
    | { type: "number"; default: number; writable?: false; }
    | { type: "number"; default: number; writable: true; min: number; max: number; }
    | { type: "text"; default: string; }
    | { type: "button"; onPress(): void; });
type Room = {
    account: string; guild: string | null; channel: string; verified: boolean; title?: string;
    stage?: boolean;
    self: Voice; peers: Map<string, Voice>; arrival: "join" | "move"; speechError?: true;
    lastStateNotices: Map<string, Partial<Record<StateField, StateNotice>>>;
    privateCall?: PrivateCall & {
        departed: Set<string>;
        complete: boolean;
    };
    // Drop an initial roster if newer updates arrive before its cache check.
    pendingRoster?: Voice[];
};
type Destination = { channel: string; render(name: string): string; };
type Job = { account: string; room?: Room; stateNotice?: StateNotice; text: string; destination?: Destination; };
type VoiceOption = { key: string; label: string; };
type SpeechLease = { id: number; ticket: string; account: string; mode: "call" | "preview"; };
type PrivateCall = { kind: 1 | 3; title: string; recipients: Map<string, Name>; };

interface Host {
    platform?: string;
    settings: { define(schema: Record<string, Setting>): Record<string, SettingsValue>; };
    storage: { get(key: string): unknown; set(key: string, value: string): void; };
    discord?: { foregroundUser?(): string | null; };
    ui?: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        toast?(message: string): void;
    };
    stores?: { sql?(sql: string, ...args: string[]): Promise<Record<string, unknown>[]>; };
    native?: NativeLibraryLoader & {
        call?(id: number, entry: string, argument?: string): string | undefined;
    };
    gateway?: Partial<Record<"ready" | "voiceStateUpdate" | "voiceStateUpdateBatch" | "callCreate" | "callDelete"
        | "channelUpdate" | "channelDelete" | "channelRecipientAdd" | "channelRecipientRemove", unknown>>;
    on?(signal: unknown, handler: (data: unknown, ok: boolean) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    sleep?(milliseconds: number): Promise<void>;
}

const title = "Narrateur vocal";
const maxPrivateRecipients = 32;
const viewChannel = 1n << 10n;
const destinationSql = verifiedVoiceOrStageLogChannel + cachePermissionSources + `
SELECT ${cachedChannelPermissionFields},
    CASE WHEN JSON_TYPE(channel.doc, '$.name') = 'text' AND LENGTH(JSON_EXTRACT(channel.doc, '$.name')) BETWEEN 1 AND 100
        THEN JSON_EXTRACT(channel.doc, '$.name') END AS name
${cachePermissionChannel} LIMIT 1`;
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
    AND JSON_TYPE(channel.doc, '$.type') = 'integer' AND JSON_EXTRACT(channel.doc, '$.type') IN (2, 13)
    AND COALESCE(JSON_TYPE(channel.doc, '$.hidden'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.deleted_at'), 'null') = 'null'
    AND COALESCE(JSON_TYPE(channel.doc, '$.redacted'), 'false') IN ('null', 'false')
    AND COALESCE(JSON_TYPE(channel.doc, '$.unavailable'), 'false') IN ('null', 'false')
    AND (JSON_TYPE(channel.doc, '$.flags') IS NULL OR (JSON_TYPE(channel.doc, '$.flags') = 'integer'
        AND JSON_EXTRACT(channel.doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(channel.doc, '$.flags') & 131072) = 0))
LIMIT 1`;
const privateCallSql = verifiedPrivateLogChannel + `, participants AS (
    SELECT JSON_EXTRACT(doc, '$.type') AS kind,
        CASE WHEN JSON_TYPE(doc, '$.name') = 'text'
            AND LENGTH(CAST(JSON_EXTRACT(doc, '$.name') AS BLOB)) <= 400
            THEN JSON_EXTRACT(doc, '$.name') END AS title,
        CASE WHEN JSON_TYPE(doc, '$.recipients') = 'array'
            AND JSON_ARRAY_LENGTH(doc, '$.recipients') BETWEEN 1 AND ${maxPrivateRecipients}
            THEN JSON_EXTRACT(doc, '$.recipients') END AS recipients
    FROM channel
    WHERE EXISTS (SELECT 1 FROM scope)
        AND EXISTS (SELECT 1 FROM owner WHERE JSON_TYPE(doc, '$.id') = 'text')
        AND JSON_TYPE(doc, '$.id') = 'text'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
), members_in_call AS (
    SELECT kind, title, CASE WHEN member.type = 'object' THEN member.value END AS member
    FROM participants CROSS JOIN JSON_EACH(recipients) AS member
    WHERE kind = 3 OR JSON_ARRAY_LENGTH(recipients) = 1
)
SELECT kind, title, JSON_EXTRACT(member, '$.id') AS id,
    CASE WHEN JSON_TYPE(member, '$.global_name') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(member, '$.global_name') AS BLOB)) <= 400
        THEN JSON_EXTRACT(member, '$.global_name') END AS global_name,
    CASE WHEN JSON_TYPE(member, '$.username') = 'text'
        AND LENGTH(CAST(JSON_EXTRACT(member, '$.username') AS BLOB)) <= 400
        THEN JSON_EXTRACT(member, '$.username') END AS username
FROM members_in_call`;
const examples = {
    join: ["Arrivées", "{{USER}} a rejoint l’appel"],
    leave: ["Départs", "{{USER}} a quitté l’appel"],
    move: ["Déplacements", "{{USER}} a changé de salon"],
    mute: ["Couper mon micro", "Micro coupé dans {{CHANNEL}}"],
    unmute: ["Rétablir mon micro", "Micro rétabli dans {{CHANNEL}}"],
    deafen: ["Couper mon son", "Son coupé dans {{CHANNEL}}"],
    undeafen: ["Rétablir mon son", "Son rétabli dans {{CHANNEL}}"]
} satisfies Record<PhraseKind, [string, string]>;
const peerStatePhrases = {
    effectiveMute: ["a réactivé son micro", "a le micro coupé"],
    effectiveDeaf: ["entend de nouveau l’appel", "n’entend plus l’appel"],
    stream: ["a arrêté son partage d’écran", "a lancé un partage d’écran"]
} satisfies Record<StateField, [string, string]>;
const defaultStateCooldown = 1500;
const voiceKey = /^(?:default|[a-f0-9]{16})(?![\s\S])/;
const leaseReply = /^ready:([a-f0-9]{16})(?![\s\S])/;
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

function boolean(value: unknown): boolean | undefined {
    if (typeof value === "boolean") return value;
}

function effectiveVoiceState(local: boolean | undefined, server: unknown): boolean | undefined {
    const forced = boolean(server);
    if (local === true || forced === true) return true;
    if (local === false && forced === false) return false;
}

function eventVoice(data: unknown): Voice | undefined {
    const row = object(data);
    if (!row || !validId(row.user_id) || (row.channel_id !== null && !validId(row.channel_id))
        || (row.guild_id != null && !validId(row.guild_id))) return;
    const session = voiceSession(row.session_id) ? row.session_id : undefined;
    const mute = boolean(row.self_mute);
    const deaf = boolean(row.self_deaf);
    // Go Live is optionally present in a full Voice State. A partial event cannot establish a stop.
    const stream = !("self_stream" in row) && session && mute !== undefined && deaf !== undefined
        && typeof row.mute === "boolean" && typeof row.deaf === "boolean" ? false : boolean(row.self_stream);
    return {
        user: row.user_id,
        channel: typeof row.channel_id === "string" ? row.channel_id : null,
        guild: typeof row.guild_id === "string" ? row.guild_id : null,
        session, mute, deaf, stream,
        suppressed: boolean(row.suppress),
        effectiveMute: effectiveVoiceState(mute, row.mute),
        effectiveDeaf: effectiveVoiceState(deaf, row.deaf),
        name: nameFor(row.user_id, object(row.member)?.user, row.member)
    };
}

function voiceSession(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 128 && !/\p{Cc}/u.test(value);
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

export function registerVcNarrator(host: Host, library: NativeLibrary | null | undefined, defaults: AnnouncementPreferences = {}) {
    const { native, ui, stores, gateway } = host;
    if (host.platform !== "windows"
        || typeof native?.call !== "function" || typeof ui?.choose !== "function"
        || typeof ui.currentPlace !== "function" || typeof stores?.sql !== "function" || typeof host.sleep !== "function"
        || typeof host.storage?.get !== "function" || typeof host.storage.set !== "function"
        || !gateway?.ready || !gateway.voiceStateUpdate || typeof host.on !== "function"
        || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;

    const availableLoad = bindNativeLibrary(native, library,
        url => /^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-native-vc-narrator-x64\.dll(?![\s\S])/i.test(url));
    if (!availableLoad) return;
    const load = availableLoad;
    const accountLocation = sunbirdAccountLocation({ ui, discord: host.discord });
    const choose = ui.choose.bind(ui);
    const sql = stores.sql.bind(stores);
    const call = native.call.bind(native);
    const sleep = host.sleep.bind(host);
    let active = true;
    let observed: string | null | undefined;
    let ready: { account: string; session: string; name?: Name; } | undefined;
    let room: Room | undefined;
    let libraryId: number | undefined;
    let loading: Promise<number> | undefined;
    let loadUnavailable = false;
    let speechLease: SpeechLease | undefined;
    let ownershipUnavailable = false;
    let occupiedNotice = false;
    let chooser: object | undefined;
    let queue: { jobs: Job[]; running: boolean; } = { jobs: [], running: false };

    const actions = {
        vcNarratorVoice: { type: "button", title: "Choisir une voix Windows", onPress: () => { void pickVoice(); } },
        vcNarratorSample: { type: "button", title: "Écouter un exemple de narration", onPress: sample },
        vcNarratorPreview: { type: "button", title: "Tester une annonce personnalisée",
            description: "Utilise {{USER}}, {{DISPLAY_NAME}}, {{NICKNAME}} et {{CHANNEL}} dans les textes. Laisse un texte vide pour couper son annonce.",
            onPress: () => { void previewPhrase(); } }
    } as const;
    const fields: Record<string, Setting> = {
        vcNarratorEnabled: {
            type: "switch", default: false, title: "Annoncer les événements de mon appel vocal",
            description: "Le narrateur identifie ta session à la connexion de Discord. Après avoir chargé le paquet Sunbird, reconnecte ton compte. La suite et le paquet autonome partagent une seule voix active.",
            onChange() { loadUnavailable = false; resetRoom(); }
        },
        vcNarratorStages: {
            type: "switch", default: false, title: "Annoncer les intervenants des conférences",
            description: "Pendant une scène que tu as rejointe, le narrateur ignore les arrivées du public.",
            onChange() { if (room?.stage) resetRoom(); }
        },
        vcNarratorVolume: { type: "number", default: 1, title: "Volume de la narration (0 à 1)", onChange: cancelSpeech },
        vcNarratorRate: { type: "number", default: 1, title: "Vitesse de la narration (0,1 à 10)", onChange: cancelSpeech },
        vcNarratorSayOwnName: { type: "switch", default: false, title: "Prononcer mon nom", onChange: cancelSpeech },
        vcNarratorLatinOnly: { type: "switch", default: false, title: "Garder les lettres latines dans les noms", onChange: cancelSpeech },
        ...actions,
        announceOthersMute: { type: "switch", default: defaults.announceOthersMute === true, title: "Annoncer les changements de micro des participants", onChange: cancelSpeech },
        announceOthersDeafen: { type: "switch", default: defaults.announceOthersDeafen === true, title: "Annoncer les changements de son des participants", onChange: cancelSpeech },
        announceOthersStream: { type: "switch", default: defaults.announceOthersStream === true, title: "Annoncer les partages d’écran des participants", onChange: cancelSpeech },
        announceSelfStream: { type: "switch", default: defaults.announceSelfStream === true, title: "Annoncer mes partages d’écran", onChange: cancelSpeech },
        stateChangeCooldownMs: {
            type: "number", writable: true, min: 0, max: 10_000,
            default: isPortableNarratorStateCooldownMs(defaults.stateChangeCooldownMs) ? defaults.stateChangeCooldownMs : defaultStateCooldown,
            title: "Délai entre annonces du même type (ms)",
            description: "De 0 à 10 000 ms, par participant et type de changement.",
            onChange: cancelSpeech
        }
    };
    for (const [kind, [label, defaults]] of Object.entries(examples)) {
        fields[kind + "Message"] = { type: "text", default: defaults, title: label + " · texte à annoncer", onChange: cancelSpeech };
    }
    const settings = host.settings.define(fields);

    function account() {
        try {
            const id = accountLocation.currentPlace?.().currentUserId;
            if (active && validId(id) && (observed === undefined || observed === id)) return id;
        } catch { }
    }

    function notice(message: string) { try { ui?.toast?.(message); } catch { } }

    function cancelSpeech() {
        queue = { jobs: [], running: false };
        const lease = speechLease;
        if (lease) try {
            if (call(lease.id, "midnightcord_narrator_stop_owned", lease.ticket) === "stale") speechLease = undefined;
        } catch { }
    }

    function releaseSpeech() {
        const lease = speechLease;
        speechLease = undefined;
        if (lease) try { call(lease.id, "midnightcord_narrator_release", lease.ticket); } catch { }
    }

    function resetRoom() {
        room = undefined;
        queue = { jobs: [], running: false };
        occupiedNotice = false;
        releaseSpeech();
    }

    function getLibrary(retry = false) {
        if (retry) loadUnavailable = false;
        if (libraryId !== undefined) return Promise.resolve(libraryId);
        if (loadUnavailable) return Promise.reject(new Error());
        return loading ??= load().then(id => {
            if (!Number.isSafeInteger(id) || id < 0 || id > 0xffffffff) throw new Error();
            if (active) libraryId = id;
            return id;
        }).catch(error => { loadUnavailable = true; throw error; }).finally(() => { loading = undefined; });
    }

    function current(job: Job) {
        if (account() !== job.account) return false;
        if (!job.room) return true;
        if (room !== job.room || !room.verified || settings.vcNarratorEnabled !== true) return false;
        if (room.guild === null && !selectedPrivate(room.account, room.channel)) return false;
        const notice = job.stateNotice;
        if (!notice) return true;
        const state = notice.user === room.account ? room.self : room.peers.get(notice.user);
        return room.lastStateNotices.get(notice.user)?.[notice.field] === notice
            && state?.session === notice.session && state[notice.field] === notice.value;
    }

    function voiceFor(owner: string) {
        const key = host.storage.get("voice:" + owner);
        return typeof key === "string" && voiceKey.test(key) ? key : "default";
    }

    function quantity(option: SettingsValue, min: number, max: number) {
        return typeof option === "number" && Number.isFinite(option)
            ? Math.min(max, Math.max(min, option)) : 1;
    }

    function claimSpeech(id: number, job: Job): SpeechLease | undefined {
        const mode = job.room ? "call" : "preview";
        const previous = speechLease;
        if (previous?.id === id && previous.account === job.account
            && (previous.mode === "call" || mode === "preview")) return previous;
        releaseSpeech();
        let response;
        if (!ownershipUnavailable) {
            try { response = call(id, "midnightcord_narrator_claim", `VN2 ${mode}`); }
            catch { ownershipUnavailable = true; }
        }
        if (response === "occupied") {
            if (!job.room || !occupiedNotice) notice("Le narrateur vocal est déjà utilisé par un autre module.");
            occupiedNotice = true;
            return;
        }
        const ticket = leaseReply.exec(response ?? "")?.[1];
        if (!ticket || ticket === "0000000000000000") {
            if (!job.room || !job.room.speechError) {
                if (job.room) job.room.speechError = true;
                notice(ownershipUnavailable ? "Mets à jour la bibliothèque du narrateur vocal Windows."
                    : "Impossible de réserver le narrateur vocal Windows.");
            }
            return;
        }
        occupiedNotice = false;
        return speechLease = { id, ticket, account: job.account, mode };
    }

    async function destinationText(job: Job, destination: Destination) {
        const guildId = job.room?.guild;
        if (!guildId) return job.text;
        const scope = { accountId: job.account, guildId, channelId: destination.channel };
        const args = logScopeArgs(scope);
        if (!args) return job.text;
        try {
            const rows = await sql(destinationSql, ...args, guildId.padStart(20, "0"), logCacheKey(guildId, job.account));
            const row = rows.length === 1 ? rows[0] : undefined;
            if (!row) return job.text;
            const access = effectiveCachedPermissions(scope, row as CachedChannelPermissions);
            const name = words(row.name, 64, settings.vcNarratorLatinOnly === true);
            if (name && access !== undefined && (access & viewChannel) !== 0n) return destination.render(name);
        } catch { }
        return job.text;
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
                let refreshed = false;
                for (let attempt = 0; attempt < 20 && queue === local && current(job); attempt++) {
                    if (job.room?.privateCall && !await verifyPrivateSpeech(job.room)) break;
                    const text = job.destination ? await destinationText(job, job.destination) : job.text;
                    if (!text || queue !== local || !current(job)) break;
                    const argument = JSON.stringify({ text, voice: voiceFor(job.account), rate, volume });
                    const lease = claimSpeech(id, job);
                    if (!lease) { local.jobs.length = 0; break; }
                    const status = call(id, "midnightcord_narrator_speak_owned", lease.ticket + "\n" + argument);
                    if (status === "stale") {
                        speechLease = undefined;
                        if (refreshed) break;
                        refreshed = true;
                        continue;
                    }
                    if (status === "busy") {
                        await sleep(150);
                        continue;
                    }
                    if (status !== "spoken" && status !== "silent" && (!job.room || !job.room.speechError)) {
                        if (job.room) job.room.speechError = true;
                        notice("Impossible de lancer la voix Windows choisie.");
                    }
                    if (status !== "spoken" && lease.mode === "preview") releaseSpeech();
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

    function renderPhrase(event: PhraseKind, name: Name | undefined, channel: string, self = false, stage = false) {
        const template = settings[event + "Message"];
        if (typeof template !== "string" || !template.trim()) return "";
        const lat = settings.vcNarratorLatinOnly === true;
        const sayName = !self || settings.vcNarratorSayOwnName === true;
        if (sayName && !name) return "";
        const spoken = (value?: string) => sayName ? words(value, 40, lat) || "Quelqu’un" : "";
        const tokens = {
            USER: spoken(name?.username),
            DISPLAY_NAME: spoken(name?.display),
            NICKNAME: spoken(name?.nickname),
            CHANNEL: channel
        };
        const fallback = self && !sayName && template === examples[event][1]
            ? (event === "join" ? "Tu as rejoint l’appel" : event === "move" ? "Tu as changé de salon" : undefined) : undefined;
        const phrase = stage && template === examples[event][1]
            ? (fallback ?? template).replace("l’appel", "la scène") : fallback ?? template;
        return words(phrase.replace(/\{\{(USER|DISPLAY_NAME|NICKNAME|CHANNEL)\}\}/g,
            (_match, field: keyof typeof tokens) => tokens[field]), 180);
    }

    function announce(scope: Room, event: PhraseKind, name: Name | undefined, self = false, movedTo?: string) {
        if (room !== scope || !scope.verified) return;
        const speaker = self && scope.guild ? scope.self.name ?? name : name;
        const render = (channel: string) => renderPhrase(event, speaker, channel, self, scope.stage);
        // A peer's destination is outside this call. Never announce its name without VIEW_CHANNEL.
        const channel = movedTo ? "un autre salon" : words(scope.title, 64, settings.vcNarratorLatinOnly === true)
            || (scope.guild === null ? "appel privé" : "salon vocal");
        const text = render(channel);
        if (!text) return;
        const destination = movedTo && typeof settings.moveMessage === "string" && settings.moveMessage.includes("{{CHANNEL}}")
            ? { channel: movedTo, render } : undefined;
        enqueue({ account: scope.account, room: scope, text, destination });
    }

    function stateChanged(before: Voice, next: Voice, field: StateField) {
        return typeof before[field] === "boolean" && typeof next[field] === "boolean" && before[field] !== next[field];
    }

    function announceState(scope: Room, before: Voice, next: Voice, field: StateField, self: boolean) {
        const { session, user } = next;
        const value = next[field];
        if (room !== scope || !scope.verified || !session || before.session !== session
            || typeof value !== "boolean" || !stateChanged(before, next, field)) return;
        const name = self ? (scope.guild ? next.name : undefined) ?? ready?.name : next.name;
        const includeName = !self || settings.vcNarratorSayOwnName === true;
        const speaker = words(name?.nickname, 40, settings.vcNarratorLatinOnly === true);
        if (includeName && !speaker) return;
        const text = includeName ? speaker + " " + peerStatePhrases[field][value ? 1 : 0]
            : value ? "Tu as lancé un partage d’écran" : "Tu as arrêté ton partage d’écran";
        const valueMs = settings.stateChangeCooldownMs;
        const cooldown = typeof valueMs === "number" && Number.isFinite(valueMs)
            ? Math.min(10_000, Math.max(0, valueMs)) : defaultStateCooldown;
        const now = Date.now();
        const history = scope.lastStateNotices.get(user) ?? {};
        const last = history[field]?.time;
        if (cooldown > 0 && last !== undefined && now >= last && now - last < cooldown) return;
        const notice: StateNotice = { user, session, field, value, time: now };
        history[field] = notice;
        scope.lastStateNotices.set(user, history);
        enqueue({ account: scope.account, room: scope, stateNotice: notice, text });
    }

    function soundForSelf(scope: Room, before: Voice, next: Voice) {
        if (typeof before.deaf === "boolean" && typeof next.deaf === "boolean" && before.deaf !== next.deaf) {
            announce(scope, next.deaf ? "deafen" : "undeafen", ready?.name, true);
        } else if (typeof before.mute === "boolean" && typeof next.mute === "boolean" && before.mute !== next.mute) {
            announce(scope, next.mute ? "mute" : "unmute", ready?.name, true);
        }
    }

    function selectedPrivate(owner: string, channel: string) {
        try {
            const place = ui?.currentPlace?.();
            return place?.currentUserId === owner && place.channelId === channel && place.guildId == null;
        } catch { return false; }
    }

    async function privateCall(scope: Room): Promise<PrivateCall | undefined> {
        const args = logScopeArgs({ accountId: scope.account, channelId: scope.channel, guildId: null }, true);
        if (!args || !selectedPrivate(scope.account, scope.channel)) return;
        const rows = await sql(privateCallSql, ...args);
        const kind = rows[0]?.kind;
        if (kind !== 1 && kind !== 3 || rows.length > maxPrivateRecipients || (kind === 1 && rows.length !== 1)) return;
        const title = words(rows[0].title, 64);
        const members = new Map<string, Name>();
        for (const row of rows) {
            if (row.kind !== kind || !validId(row.id) || members.has(row.id)) return;
            const display = words(row.global_name, 40);
            const username = words(row.username, 40) || display || "Participant";
            members.set(row.id, { username, display: display || username, nickname: display || username });
        }
        members.delete(scope.account);
        if (members.size > 0) return { kind, title, recipients: members };
    }

    async function verifyPrivateSpeech(scope: Room) {
        const expected = scope.privateCall;
        if (!expected) return false;
        try {
            const current = await privateCall(scope);
            if (room !== scope || account() !== scope.account || !selectedPrivate(scope.account, scope.channel)) return false;
            if (current?.kind === expected.kind && current.title === expected.title
                && current.recipients.size === expected.recipients.size
                && [...current.recipients].every(([id, name]) => {
                    const before = expected.recipients.get(id);
                    return before?.username === name.username && before.display === name.display;
                })) return true;
        } catch { }
        if (room === scope) resetRoom();
        return false;
    }

    function seedPrivateRoster(scope: Room, initial: Voice[]) {
        const call = scope.privateCall;
        if (!call) return;
        call.complete = initial.every(row => call.recipients.has(row.user));
        if (!call.complete) return;
        scope.peers.clear();
        scope.lastStateNotices.clear();
        call.departed.clear();
        for (const row of initial) peerVoice(scope, row, true);
    }

    async function verifyRoom(scope: Room) {
        try {
            if (scope.guild === null) {
                const call = await privateCall(scope);
                if (room !== scope || account() !== scope.account || settings.vcNarratorEnabled !== true) return;
                if (!call || !selectedPrivate(scope.account, scope.channel)) return resetRoom();
                scope.privateCall = { ...call, departed: new Set(), complete: false };
                scope.title = call.title;
                const initial = scope.pendingRoster;
                scope.pendingRoster = undefined;
                if (initial) seedPrivateRoster(scope, initial);
            } else {
                const rows = await sql(vcNarratorRoomSql, scope.account, logCacheKey(scope.guild, scope.channel), scope.channel, scope.guild);
                if (room !== scope || account() !== scope.account || settings.vcNarratorEnabled !== true) return;
                const channel = rows.length === 1 ? rows[0] : undefined;
                if (channel?.owner !== scope.account || channel.id !== scope.channel || channel.guild !== scope.guild
                    || (channel.type !== 2 && !(channel.type === 13 && settings.vcNarratorStages === true))) return resetRoom();
                scope.stage = channel.type === 13;
                if (scope.stage) {
                    // A join batch can arrive before the channel lookup completes.
                    // Only confirmed speakers may subsequently produce a departure notice.
                    for (const [user, peer] of scope.peers) {
                        if (!peer.session || peer.suppressed !== false) scope.peers.delete(user);
                    }
                }
                scope.title = words(channel.name, 64);
            }
            scope.verified = true;
            announce(scope, scope.arrival, ready?.name, true);
        } catch {
            if (room === scope) resetRoom();
        }
    }

    function ownVoice(owner: string, row: Voice, initial?: Voice[]) {
        if (ready?.account !== owner || row.session !== ready.session) return;
        const same = room?.account === owner && room.channel === row.channel && room.guild === row.guild;
        if (same && room) {
            const before = room.self;
            room.self = { ...row, name: row.name ?? before.name };
            if (initial) {
                if (room.verified) seedPrivateRoster(room, initial);
                else room.pendingRoster = initial;
            } else {
                soundForSelf(room, before, row);
                if (settings.announceSelfStream === true) announceState(room, before, room.self, "stream", true);
            }
            return;
        }
        const arrival = room?.verified ? "move" : "join";
        resetRoom();
        if (!row.channel || (row.guild === null && !selectedPrivate(owner, row.channel))) return;
        const scope: Room = room = {
            account: owner, guild: row.guild, channel: row.channel,
            verified: false, self: row, peers: new Map(), arrival, lastStateNotices: new Map(), pendingRoster: initial
        };
        void verifyRoom(scope);
    }

    function peerVoice(scope: Room, row: Voice, initial: boolean) {
        if (row.guild !== scope.guild) return;
        const call = scope.privateCall;
        const privateName = call?.recipients.get(row.user);
        if (scope.guild === null && (!privateName || !row.session)) return;
        const before = scope.peers.get(row.user);
        const inside = row.channel === scope.channel;
        if (scope.stage) {
            if (settings.vcNarratorStages !== true || !row.session) return;
            if (inside && row.suppressed !== false) {
                if (row.suppressed === true && before?.session === row.session) {
                    scope.peers.delete(row.user);
                    scope.lastStateNotices.delete(row.user);
                    if (!initial) announce(scope, "leave", row.name ?? before.name);
                }
                return;
            }
            if (!inside && before?.session !== row.session) return;
        }
        if (inside) {
            if (!before && scope.peers.size >= maxPeers) return;
            const sameSession = row.session && before?.session === row.session;
            const next = { ...row, name: privateName ?? row.name ?? (sameSession ? before?.name : undefined) };
            scope.peers.set(row.user, next);
            const firstArrival = call?.departed.delete(row.user) || call?.complete;
            if (!initial && !before && (!call || firstArrival)) announce(scope, "join", next.name);
            if (before && sameSession && !initial) {
                if (settings.announceOthersStream === true) announceState(scope, before, next, "stream", false);
                if (settings.announceOthersDeafen === true && stateChanged(before, next, "effectiveDeaf")) {
                    announceState(scope, before, next, "effectiveDeaf", false);
                } else if (settings.announceOthersMute === true) {
                    announceState(scope, before, next, "effectiveMute", false);
                }
            }
        } else if (before && (!before.session || row.session === before.session)) {
            scope.peers.delete(row.user);
            scope.lastStateNotices.delete(row.user);
            call?.departed.add(row.user);
            if (!call && row.channel) announce(scope, "move", row.name ?? before.name, false, row.channel);
            else if (!initial) announce(scope, "leave", privateName ?? row.name ?? before.name);
        }
    }

    function observe(rows: Voice[], batch: boolean) {
        const owner = account();
        if (!owner || settings.vcNarratorEnabled !== true || ready?.account !== owner) {
            if (room) resetRoom();
            return;
        }
        if (room?.guild === null && !selectedPrivate(owner, room.channel)) resetRoom();
        const original = room;
        const own = rows.filter(row => row.user === owner);
        if (own.length > 1) {
            resetRoom();
            return;
        }
        if (own[0]) ownVoice(owner, own[0]);
        const scope = room;
        if (!scope) return;
        const initial = batch && (original !== scope || scope.guild === null);
        let unambiguous = rows;
        if (scope.guild === null && batch) {
            const counts = new Map<string, number>();
            for (const row of rows) counts.set(row.user, (counts.get(row.user) ?? 0) + 1);
            unambiguous = rows.filter(row => {
                if (counts.get(row.user) === 1) return true;
                uncertainPrivateRow(row.user, row.channel, row.guild);
                return false;
            });
        }
        for (const row of unambiguous) {
            if (row.user === owner) continue;
            if (row.guild === null && scope.pendingRoster
                && (row.channel === scope.channel || scope.pendingRoster.some(peer => peer.user === row.user))) {
                scope.pendingRoster = undefined;
            }
            peerVoice(scope, row, initial);
        }
    }

    function uncertainPrivateRow(user: unknown, channel: unknown, guild: unknown) {
        const scope = room;
        if (scope?.guild !== null || (channel !== scope.channel
            && !(guild == null && validId(user) && (scope.peers.has(user) || scope.pendingRoster?.some(peer => peer.user === user))))) return;
        scope.pendingRoster = undefined;
        if (scope.privateCall) {
            scope.privateCall.complete = false;
            if (validId(user)) scope.privateCall.departed.delete(user);
        }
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

    async function previewPhrase() {
        const owner = account();
        if (!owner || chooser) return;
        const ticket = chooser = {};
        const events = Object.keys(examples) as PhraseKind[];
        try {
            const index = await choose({ title: actions.vcNarratorPreview.title, options: events.map(event => examples[event][0]) });
            if (chooser !== ticket || account() !== owner || !Number.isInteger(index) || !events[index]) return;
            // Preview the actual template with fictional names, even outside a call or before READY.
            const text = renderPhrase(events[index], { username: "alex", display: "Alex Martin", nickname: "Lex" }, "Général");
            if (!text) return notice("Cette annonce est vide ou ne peut pas être lue.");
            loadUnavailable = false;
            enqueue({ account: owner, text });
        } catch {
            if (chooser === ticket && account() === owner) notice("Impossible de choisir une annonce.");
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
        if (!owner || object(value?.user)?.id !== owner || !voiceSession(value?.session_id)) return;
        const old = ready;
        ready = { account: owner, session: value.session_id, name: nameFor(owner, value.user) };
        if (old?.session !== ready.session || old?.account !== owner) resetRoom();
    });
    host.on(gateway.voiceStateUpdate, (data, ok) => {
        if (ok !== true || settings.vcNarratorEnabled !== true) return;
        const value = eventVoice(data);
        if (!value?.session) {
            const raw = object(data);
            uncertainPrivateRow(raw?.user_id, raw?.channel_id, raw?.guild_id);
        }
        if (value) observe([value], false);
    });
    if (gateway.voiceStateUpdateBatch) host.on(gateway.voiceStateUpdateBatch, (data, ok) => {
        if (ok !== true || settings.vcNarratorEnabled !== true) return;
        const envelope = object(data);
        const values = Array.isArray(data) ? data : envelope?.voice_states;
        if (!Array.isArray(values) || values.length > 128) return;
        const voices: Voice[] = [];
        for (const raw of values) {
            const value = eventVoice(raw);
            if (value?.guild === null && envelope?.guild_id != null) continue;
            if (!value?.session) {
                const row = object(raw);
                uncertainPrivateRow(row?.user_id, row?.channel_id, row?.guild_id ?? envelope?.guild_id);
            }
            if (value) voices.push(value);
        }
        observe(voices, true);
    });
    if (gateway.callCreate) host.on(gateway.callCreate, (data, ok) => {
        if (ok !== true || settings.vcNarratorEnabled !== true) return;
        const owner = account();
        const event = object(data);
        const channel = event?.channel_id;
        if (!owner || ready?.account !== owner || !validId(channel) || event?.guild_id != null
            || !selectedPrivate(owner, channel)) return;
        const rows = event?.voice_states;
        if (!Array.isArray(rows) || rows.length < 1 || rows.length > maxPrivateRecipients + 1) return;
        const present = new Map<string, Voice>();
        for (const raw of rows) {
            const row = eventVoice(raw);
            if (!row?.session || row.guild !== null || row.channel !== channel || present.has(row.user)) return;
            present.set(row.user, row);
        }
        const own = present.get(owner);
        if (own?.session !== ready.session) return;
        present.delete(owner);
        ownVoice(owner, own, [...present.values()]);
    });
    for (const [signal, key] of [
        [gateway.callDelete, "channel_id"], [gateway.channelDelete, "id"], [gateway.channelUpdate, "id"],
        [gateway.channelRecipientAdd, "channel_id"], [gateway.channelRecipientRemove, "channel_id"]
    ] as const) {
        if (signal == null) continue;
        host.on(signal, (data, ok) => {
            if (ok !== true || !room || object(data)?.[key] !== room.channel) return;
            if (room.guild === null || (key === "id" && (room.stage || !room.verified || signal === gateway.channelDelete))) resetRoom();
        });
    }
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
    return {
        title,
        description: "VcNarrator et VcNarratorCustom annoncent les événements de ton appel avec une voix Windows.",
        enabledSetting: "vcNarratorEnabled",
        buttons: Object.values(actions).map(({ title: label, onPress }) => ({ label, onPress }))
    };
}
