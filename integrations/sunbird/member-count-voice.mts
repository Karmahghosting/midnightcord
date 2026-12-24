/* Midnightcord MemberCount using Sunbird's visible native channel rows. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: unknown; guildId?: unknown; };
type VisibleRow = { channelId?: unknown; currentUserId?: unknown; visible?: true; };
type Remover = (() => void) & { update?(channelId?: string): void; };
type CacheRow = { owner?: unknown; id?: unknown; };
type Scope = { accountId: string; guildId: string; };
type Realm = Scope & {
    rooms: Map<string, "pending" | "visible" | "rejected">;
    participants: Map<string, string>;
    counts: Map<string, number>;
    seeded: Set<string>;
    validating: boolean;
};
type State = { user: string; channel: string | null; };

export interface MemberVoiceCountHost {
    platform?: string;
    ui: {
        supportsVisibleChannelDecorationContext?: boolean;
        currentPlace?(): Place;
        addChannelDecoration?(options: {
            side: "end"; observeVisible: true; render(context: VisibleRow): string | null;
        }): Remover;
    };
    stores?: MessageLogStores;
    gateway?: {
        guildCreate?: unknown; guildDelete?: unknown; guildRoleUpdate?: unknown; guildRoleDelete?: unknown;
        guildMemberUpdate?: unknown; voiceStateUpdate?: unknown; voiceStateUpdateBatch?: unknown; ready?: unknown;
        channelUpdate?: unknown; channelDelete?: unknown;
    };
    hook?(signal: unknown, handler: { after(payload: unknown, ok: boolean): void; }): void;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxRooms = 256;
const maxParticipants = 4_096;
const watchInterval = 1_000;
const batchSize = 32;
const hiddenChannel = 1 << 17;

const voiceRows = `WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), local_account AS (
    SELECT JSON_EXTRACT(doc, '$.id') AS id FROM owner
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?1
), observed AS (
    SELECT JSON_EXTRACT(value, '$[0]') AS id, JSON_EXTRACT(value, '$[1]') AS cache_key FROM JSON_EACH(?2)
), documents AS (
    SELECT observed.id, ${logCacheDocument} AS doc FROM observed JOIN channels ON channels.k = observed.cache_key
    WHERE EXISTS (SELECT 1 FROM local_account)
), valid AS (
    SELECT id FROM documents
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            OR (JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = ?3))
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (2, 13)
        AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'false') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${hiddenChannel}) = 0))
)
SELECT id AS owner, NULL AS id FROM local_account
UNION ALL SELECT NULL, id FROM valid`;

function object(value: unknown) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function readState(value: Record<string, unknown> | undefined) {
    const user = value?.user_id;
    const channel = value?.channel_id;
    if (isSnowflake(user) && (channel === null || isSnowflake(channel))) return { user, channel };
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.accountId === right?.accountId && left.guildId === right.guildId;
}

export function createMemberVoiceCount(host: MemberVoiceCountHost, enabled: () => boolean, showCounts = true) {
    const { ui, gateway, stores } = host;
    if (host.platform !== "windows" || ui.supportsVisibleChannelDecorationContext !== true || !gateway?.guildCreate
        || !gateway.voiceStateUpdate || typeof host.hook !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.addChannelDecoration !== "function" || typeof stores?.sql !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const addDecoration = ui.addChannelDecoration.bind(ui);
    const hook = host.hook.bind(host);
    const local = stores;
    const sleep = host.sleep.bind(host);
    let active = true;
    let lease: object | undefined;
    let observedAccount: string | null | undefined;
    let decorator: Remover | undefined;
    let realm: Realm | undefined;

    function foreground(): Scope | undefined {
        try {
            const { currentUserId, guildId } = getPlace();
            if (isSnowflake(currentUserId) && isSnowflake(guildId)
                && (observedAccount === undefined || observedAccount === currentUserId)) return { accountId: currentUserId, guildId };
        } catch { }
    }

    function current(expected: Realm) {
        return active && lease !== undefined && enabled() && realm === expected && sameScope(expected, foreground());
    }

    function redraw(channelId?: string) {
        if (!showCounts) return;
        try { decorator?.update?.(channelId); } catch { }
    }

    function clearRealm() {
        const previous = realm;
        realm = undefined;
        if (previous?.counts.size) redraw();
    }

    async function watch(expected: Realm) {
        try { while (current(expected)) await sleep(watchInterval); }
        finally { if (realm === expected) clearRealm(); }
    }

    async function validateRooms(expected: Realm) {
        try {
            while (current(expected)) {
                const batch = [...expected.rooms].filter(([, state]) => state === "pending").slice(0, batchSize).map(([id]) => id);
                if (!batch.length) return;
                let approved = new Set<string>();
                try {
                    const keys = JSON.stringify(batch.map(id => [id, logCacheKey(expected.guildId, id)]));
                    const [owner, ...rows] = await local.sql<CacheRow>(voiceRows, expected.accountId, keys, expected.guildId);
                    if (owner?.owner === expected.accountId && owner.id === null && rows.length <= batch.length
                        && rows.every(row => row?.owner === null && typeof row.id === "string" && batch.includes(row.id))) {
                        approved = new Set(rows.map(row => row.id as string));
                    }
                } catch { }
                if (!current(expected)) return;
                for (const id of batch) {
                    expected.rooms.set(id, approved.has(id) ? "visible" : "rejected");
                    if (!approved.has(id)) forgetRoom(expected, id);
                    else if (expected.counts.has(id)) redraw(id);
                }
            }
        } finally { expected.validating = false; }
    }

    function attach(scope: Scope) {
        const expected: Realm = { ...scope, rooms: new Map(), participants: new Map(), counts: new Map(), seeded: new Set(), validating: false };
        realm = expected;
        void watch(expected).catch(() => { });
        return expected;
    }

    function render({ channelId, visible, currentUserId }: VisibleRow) {
        if (!active || lease === undefined || !enabled() || !isSnowflake(channelId)) return null;
        const scope = foreground();
        if (realm && !sameScope(realm, scope)) clearRealm();
        if (!scope || (currentUserId != null && currentUserId !== scope.accountId)) return null;
        if (visible === true && currentUserId === scope.accountId) {
            const expected = realm ?? attach(scope);
            if (!expected.rooms.has(channelId) && expected.rooms.size < maxRooms) {
                expected.rooms.set(channelId, "pending");
                if (!expected.validating) {
                    expected.validating = true;
                    void Promise.resolve().then(() => validateRooms(expected));
                }
            }
        }
        const expected = realm;
        if (expected?.rooms.get(channelId) !== "visible") return null;
        const count = expected.counts.get(channelId);
        return showCounts && count ? `${count} en vocal` : null;
    }

    function count(expected: Realm, id: string, delta: number) {
        const next = (expected.counts.get(id) ?? 0) + delta;
        if (next > 0) expected.counts.set(id, next);
        else expected.counts.delete(id);
    }

    function tracked(expected: Realm, channel: string | null) {
        if (channel && expected.seeded.has(channel)) return channel;
    }

    function apply(expected: Realm, state: State, changes: Set<string>) {
        const previous = expected.participants.get(state.user);
        const channel = tracked(expected, state.channel);
        if (previous === channel) return;
        if (previous) { count(expected, previous, -1); changes.add(previous); }
        if (channel) {
            expected.participants.set(state.user, channel);
            count(expected, channel, 1);
            changes.add(channel);
        } else expected.participants.delete(state.user);
    }

    function forgetRoom(expected: Realm, id: string) {
        expected.seeded.delete(id);
        expected.counts.delete(id);
        for (const [user, channel] of expected.participants) if (channel === id) expected.participants.delete(user);
    }

    function clearSnapshot(expected: Realm) {
        const changed = expected.counts.size > 0;
        expected.seeded.clear();
        expected.participants.clear();
        expected.counts.clear();
        if (changed) redraw();
    }

    function baseline(payload: unknown) {
        const expected = realm;
        const guild = object(payload);
        if (!expected || !current(expected) || guild?.id !== expected.guildId) return;
        const raw = guild.voice_states;
        if (guild.unavailable === true || !Array.isArray(raw) || raw.length > maxParticipants) return clearSnapshot(expected);
        const states: State[] = [];
        const seen = new Set<string>();
        for (const row of raw) {
            const source = object(row);
            const state = readState(source);
            if (!state?.channel || seen.has(state.user) || (source?.guild_id != null && source.guild_id !== expected.guildId))
                return clearSnapshot(expected);
            seen.add(state.user);
            states.push(state);
        }
        const changes = new Set(expected.counts.keys());
        expected.participants.clear();
        expected.counts.clear();
        expected.seeded = new Set([...expected.rooms].filter(([, proof]) => proof !== "rejected").map(([channel]) => channel));
        for (const state of states) apply(expected, state, changes);
        for (const channel of changes) if (expected.rooms.get(channel) === "visible") redraw(channel);
    }

    function deltas(raw: unknown[], guild?: unknown) {
        const expected = realm;
        if (!expected?.seeded.size || !current(expected)) return;
        if (guild != null && guild !== expected.guildId) return;
        if (raw.length > maxParticipants) return clearSnapshot(expected);
        const changes = new Set<string>();
        for (const row of raw) {
            const source = object(row);
            const state = readState(source);
            if (guild === expected.guildId && source?.guild_id != null && source.guild_id !== guild) return clearSnapshot(expected);
            const identifiedGuild = source?.guild_id ?? guild;
            if (identifiedGuild !== expected.guildId) {
                if (identifiedGuild == null && state && (expected.participants.has(state.user) || tracked(expected, state.channel))) {
                    return clearSnapshot(expected);
                }
                continue;
            }
            if (!state) return clearSnapshot(expected);
            if (!expected.participants.has(state.user) && expected.participants.size >= maxParticipants && tracked(expected, state.channel))
                return clearSnapshot(expected);
            apply(expected, state, changes);
        }
        for (const channel of changes) if (expected.rooms.get(channel) === "visible") redraw(channel);
    }

    function observe(signal: unknown, callback: (payload: unknown) => void) {
        if (signal == null) return false;
        try {
            hook(signal, { after(payload, ok) { if (ok === true) callback(payload); } });
            return true;
        } catch { return false; }
    }

    if (!observe(gateway.guildCreate, baseline) || !observe(gateway.voiceStateUpdate, payload => deltas([payload]))) return;
    observe(gateway.voiceStateUpdateBatch, payload => {
        const envelope = object(payload);
        const rows = Array.isArray(payload) ? payload : envelope?.voice_states;
        if (Array.isArray(rows)) deltas(rows, envelope?.guild_id);
    });
    observe(gateway.ready, payload => {
        if (realm && object(object(payload)?.user)?.id === realm.accountId) clearRealm();
    });
    observe(gateway.guildDelete, payload => {
        if (realm && object(payload)?.id === realm.guildId) clearRealm();
    });
    for (const signal of [gateway.guildRoleDelete, gateway.guildRoleUpdate]) {
        observe(signal, payload => {
            if (realm && object(payload)?.guild_id === realm.guildId) clearRealm();
        });
    }
    observe(gateway.guildMemberUpdate, payload => {
        const record = object(payload);
        if (realm && record?.guild_id === realm.guildId && object(record.user)?.id === realm.accountId) clearRealm();
    });
    for (const signal of [gateway.channelDelete, gateway.channelUpdate]) {
        observe(signal, payload => {
            const channel = object(payload)?.id;
            if (realm && typeof channel === "string" && realm.rooms.has(channel)) clearRealm();
        });
    }

    function refresh() {
        if (!active || !enabled()) {
            lease = undefined;
            realm = undefined;
            const previous = decorator;
            decorator = undefined;
            try { previous?.(); } catch { }
            return;
        }
        if (!lease) {
            const selection = lease = {};
            try {
                const candidate = addDecoration({
                    side: "end", observeVisible: true, render(context) { return lease === selection ? render(context) : null; }
                });
                if (typeof candidate.update === "function") decorator = candidate;
                else {
                    lease = undefined;
                    candidate();
                }
            } catch { lease = undefined; }
        }
    }

    host.onAccountSwitch(accountId => {
        observedAccount = isSnowflake(accountId) ? accountId : null;
        clearRealm();
        redraw();
    });
    host.onUnload(() => {
        active = false;
        refresh();
    });
    function occupancy(scope: Scope, channel: string) {
        const expected = realm;
        if (!expected || !sameScope(scope, expected) || !current(expected)
            || expected.rooms.get(channel) !== "visible" || !expected.seeded.has(channel)) return;
        return { count: expected.counts.get(channel) ?? 0, joined: expected.participants.get(scope.accountId) === channel };
    }

    function joinedRoomMembers(scope: Scope, channel: string, limit: number) {
        const expected = realm;
        const state = occupancy(scope, channel);
        if (!expected || !state?.joined || state.count < 1 || state.count - 1 > limit) return;
        const members: string[] = [];
        for (const [user, room] of expected.participants) {
            if (room === channel && user !== scope.accountId) members.push(user);
        }
        if (members.length === state.count - 1) return members.sort();
    }

    function visibleTotal(scope: Scope) {
        const expected = realm;
        if (!expected || !sameScope(scope, expected) || !current(expected)) return;
        let count = 0, rooms = 0;
        for (const [channel, proof] of expected.rooms) {
            if (proof === "rejected") continue;
            if (proof !== "visible" || !expected.seeded.has(channel)) return;
            rooms++;
            count += expected.counts.get(channel) ?? 0;
        }
        if (rooms) return { count, rooms };
    }

    return { refresh, occupancy, joinedRoomMembers, visibleTotal };
}
