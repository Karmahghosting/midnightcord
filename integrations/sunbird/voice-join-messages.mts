/*
 * Midnightcord port of VoiceJoinMessages by Sqaaakoi and thororen.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, logScopeArgs, type MessageLogPlace, type MessageLogStores, sameLogScope,
    verifiedPrivateLogChannel, verifiedVoiceLogChannel } from "./message-log-cache-scope.mts";
import { type CachedChannelPermissions, cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields,
    effectiveCachedPermissions } from "./message-logger-library-cache.mts";
import { isSnowflake, maxVoiceJoinListLength, parseVoiceJoinFriends } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Text = { type: "text"; title: string; default: string; maxLength: number; onChange(): void; };
type Settings = {
    voiceJoinMessagesEnabled: Switch;
    voiceJoinMessagesSameRoom: Switch;
    voiceJoinMessagesAllowed: Text;
    voiceJoinMessagesIgnored: Text;
};
type Values = {
    readonly voiceJoinMessagesEnabled: boolean;
    readonly voiceJoinMessagesSameRoom: boolean;
    readonly voiceJoinMessagesAllowed: string;
    readonly voiceJoinMessagesIgnored: string;
};
type Defaults = {
    enabled?: boolean;
    friendDirectMessages?: boolean;
    friendDirectMessagesSelf?: boolean;
    allowedFriends?: string;
    ignoredFriends?: string;
};
type Signal = "ready" | "guildCreate" | "guildDelete" | "voiceStateUpdate" | "voiceStateUpdateBatch";
interface Host {
    settings: { define(schema: Settings): Values; };
    stores?: MessageLogStores;
    gateway?: Partial<Record<Signal, unknown>>;
    hook?(signal: unknown, handler: { after(payload: unknown, ok: boolean): void; }): void;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        toast?(text: string): void;
    };
}

type PrivateDm = MessageLogPlace & { guildId: null; };
type Voice = { user: string; channel: string | null; guild: string; };
type VoiceWitness = { friend?: string | null; self?: string | null; pending?: object; };
type Session = {
    dm: PrivateDm;
    friend?: string;
    reading: boolean;
    nextLookup: number;
    changedWhileReading: boolean;
    guilds: Map<string, VoiceWitness>;
};

const title = "Alertes de connexion vocale dans les DM";
const maxGuilds = 64;
const maxVoiceRows = 512;
const viewChannel = 1n << 10n;
const peerSql = verifiedPrivateLogChannel + ', dm_peer AS ('
    + " SELECT JSON_EXTRACT(doc, '$.recipients[0].id') AS id,"
    + " JSON_EXTRACT(doc, '$.recipients[0].global_name') AS globalName,"
    + " JSON_EXTRACT(doc, '$.recipients[0].username') AS username FROM channel"
    + " WHERE EXISTS (SELECT 1 FROM scope) AND JSON_EXTRACT(doc, '$.type') = 1"
    + " AND JSON_TYPE(doc, '$.recipients') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.recipients') = 1"
    + " AND JSON_TYPE(doc, '$.recipients[0].id') = 'text'"
    + " AND JSON_EXTRACT(doc, '$.recipients[0].id') <> ?1"
    + " AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'null') IN ('null', 'false')"
    + "), relationship_docs AS (SELECT " + logCacheDocument + " AS doc FROM relationships CROSS JOIN dm_peer"
    + " WHERE relationships.k IN (dm_peer.id, SUBSTR('00000000000000000000' || dm_peer.id, -20)) LIMIT 2)"
    + " SELECT dm_peer.id, dm_peer.globalName, dm_peer.username FROM dm_peer CROSS JOIN relationship_docs"
    + " WHERE (SELECT COUNT(*) FROM relationship_docs) = 1"
    + " AND JSON_EXTRACT(relationship_docs.doc, '$.id') = dm_peer.id"
    + " AND JSON_TYPE(relationship_docs.doc, '$.type') = 'integer' AND JSON_EXTRACT(relationship_docs.doc, '$.type') = 1"
    + " AND COALESCE(JSON_EXTRACT(relationship_docs.doc, '$.user.id'), dm_peer.id) = dm_peer.id"
    + " AND COALESCE(JSON_TYPE(relationship_docs.doc, '$.deleted'), 'null') IN ('null', 'false')"
    + " AND COALESCE(JSON_TYPE(relationship_docs.doc, '$.deleted_at'), 'null') = 'null'"
    + " AND COALESCE(JSON_TYPE(relationship_docs.doc, '$.redacted'), 'null') IN ('null', 'false')";
// The voice channel, private conversation and friendship are evaluated by the same cache read.
const dmInRoomSql = peerSql.replace(/\?([234])/g, (_, index) => "?" + (Number(index) + 5));
const roomSql = verifiedVoiceLogChannel + cachePermissionSources + ", verified_friend AS (" + dmInRoomSql + ")\n"
    + "SELECT " + cachedChannelPermissionFields + ", CASE WHEN JSON_TYPE(channel.doc, '$.name') = 'text'"
    + " THEN SUBSTR(JSON_EXTRACT(channel.doc, '$.name'), 1, 100) END AS roomName, "
    + " (SELECT globalName FROM verified_friend) AS globalName, (SELECT username FROM verified_friend) AS username "
    + cachePermissionChannel + " AND (SELECT id FROM verified_friend) = ?10 LIMIT 1";

function object(value: unknown): Record<string, unknown> | undefined {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function voice(value: unknown, guild?: string): Voice | undefined {
    const row = object(value);
    const user = row?.user_id;
    const channel = row?.channel_id;
    const resolvedGuild = row?.guild_id ?? guild;
    if (isSnowflake(user) && (channel === null || isSnowflake(channel)) && isSnowflake(resolvedGuild)
        && (guild === undefined || guild === resolvedGuild)) return { user, channel, guild: resolvedGuild };
}

function states(values: unknown, guild?: string) {
    if (!Array.isArray(values) || values.length > maxVoiceRows) return;
    const valid: Voice[] = [];
    const witnessed = new Set<string>();
    for (const value of values) {
        const state = voice(value, guild);
        if (!state || witnessed.has(state.guild + ":" + state.user)) return;
        witnessed.add(state.guild + ":" + state.user);
        valid.push(state);
    }
    return valid;
}

export function registerVoiceJoinMessages(host: Host, defaults: Defaults = {}, now = Date.now) {
    const { ui, gateway, stores } = host;
    if (gateway?.ready == null || gateway.guildCreate == null || gateway.guildDelete == null || gateway.voiceStateUpdate == null
        || typeof host.hook !== "function" || typeof stores?.sql !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.toast !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const toast = ui.toast.bind(ui);
    const hook = host.hook.bind(host);
    const sql = stores.sql.bind(stores);
    let active = true;
    let selectedAccount: string | null | undefined;
    let readyAccount: string | undefined;
    let session: Session | undefined;
    const allowedDefault = defaults.allowedFriends ?? "";
    const ignoredDefault = defaults.ignoredFriends ?? "";
    const settings = host.settings.define({
        voiceJoinMessagesEnabled: {
            type: "switch", title, default: defaults.enabled === true && defaults.friendDirectMessages !== false
                && !!parseVoiceJoinFriends(allowedDefault) && !!parseVoiceJoinFriends(ignoredDefault), onChange: refresh
        },
        voiceJoinMessagesSameRoom: {
            type: "switch", title: "Afficher aussi les arrivées dans mon propre vocal", default: defaults.friendDirectMessagesSelf === true, onChange: refresh
        },
        voiceJoinMessagesAllowed: {
            type: "text", title: "Amis autorisés (identifiants Discord)", default: parseVoiceJoinFriends(allowedDefault) ? allowedDefault : "",
            maxLength: maxVoiceJoinListLength, onChange: refresh
        },
        voiceJoinMessagesIgnored: {
            type: "text", title: "Amis ignorés (identifiants Discord)", default: parseVoiceJoinFriends(ignoredDefault) ? ignoredDefault : "",
            maxLength: maxVoiceJoinListLength, onChange: refresh
        }
    });

    function refresh() { session = undefined; }

    function foreground(): PrivateDm | undefined {
        if (!active || settings.voiceJoinMessagesEnabled !== true || !readyAccount) return;
        try {
            const place = where();
            if (place.currentUserId === readyAccount && isSnowflake(place.channelId) && place.guildId == null) {
                return { accountId: readyAccount, channelId: place.channelId, guildId: null };
            }
        } catch { }
    }

    function current(expected: Session) {
        return session === expected && sameLogScope(expected.dm, foreground());
    }

    function allowed(id: string) {
        const only = parseVoiceJoinFriends(settings.voiceJoinMessagesAllowed);
        const ignore = parseVoiceJoinFriends(settings.voiceJoinMessagesIgnored);
        return Boolean(only && ignore && (only.size === 0 || only.has(id)) && !ignore.has(id));
    }

    async function readFriend(dm: PrivateDm) {
        const args = logScopeArgs(dm, true);
        if (!args) return;
        try {
            const result = await sql<{ id: unknown; }>(peerSql, ...args);
            const [friend] = result;
            if (result.length === 1 && isSnowflake(friend.id) && friend.id !== dm.accountId && allowed(friend.id)) {
                return friend.id;
            }
        } catch { }
    }

    function observe(apply: (expected: Session, friend: string) => void) {
        const dm = foreground();
        if (session && !sameLogScope(session.dm, dm)) refresh();
        if (!dm) return;
        const expected: Session = session ??= { dm, reading: false, nextLookup: 0, changedWhileReading: false, guilds: new Map() };
        if (expected.friend) return apply(expected, expected.friend);
        if (expected.reading) { expected.changedWhileReading = true; return; }
        if (now() < expected.nextLookup) return;
        expected.reading = true;
        expected.changedWhileReading = false;
        expected.nextLookup = now() + 2_000;
        void readFriend(dm).then(friend => {
            expected.reading = false;
            if (!friend || !current(expected)) return;
            expected.friend = friend;
            if (!expected.changedWhileReading) apply(expected, friend);
        });
    }

    function witness(expected: Session, guild: string) {
        let state = expected.guilds.get(guild);
        if (!state && expected.guilds.size < maxGuilds) {
            state = {};
            expected.guilds.set(guild, state);
        }
        return state;
    }

    async function notice(expected: Session, state: VoiceWitness, joined: Voice & { channel: string; }, ticket: object) {
        const scope = { accountId: expected.dm.accountId, guildId: joined.guild, channelId: joined.channel };
        const args = logScopeArgs(scope);
        const dm = logScopeArgs(expected.dm, true);
        if (!args || !dm) return;
        const stillJoining = () => current(expected) && expected.guilds.get(joined.guild) === state && state.pending === ticket
            && state.friend === joined.channel && (settings.voiceJoinMessagesSameRoom === true
                || (state.self !== undefined && state.self !== joined.channel));
        try {
            const result = await sql<CachedChannelPermissions & { roomName: unknown; globalName: unknown; username: unknown; }>(
                roomSql, ...args, scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId), ...dm.slice(1), joined.user);
            if (!stillJoining() || result.length !== 1 || !allowed(joined.user)) return;
            const [room] = result;
            const permission = effectiveCachedPermissions(scope, room);
            if (permission === undefined || !(permission & viewChannel)) return;
            const roomName = safeProfileName(room.roomName);
            const friendName = safeProfileName(room.globalName) || safeProfileName(room.username) || "Ton ami";
            toast(roomName ? friendName + " a rejoint « " + roomName + " »." : friendName + " a rejoint un salon vocal.");
        } catch { }
        finally { if (state.pending === ticket) state.pending = undefined; }
    }

    function observeChanges(values: Voice[]) {
        observe((expected, friend) => {
            for (const row of values) {
                if (row.user === expected.dm.accountId) {
                    const state = witness(expected, row.guild);
                    if (state) state.self = row.channel;
                }
            }
            for (const row of values) {
                if (row.user !== friend) continue;
                const state = witness(expected, row.guild);
                if (!state || state.friend === row.channel) continue;
                const previous = state.friend;
                state.friend = row.channel;
                state.pending = undefined;
                if (previous !== null || !row.channel || (settings.voiceJoinMessagesSameRoom !== true
                    && (state.self === undefined || state.self === row.channel))) continue;
                const ticket = state.pending = {};
                void notice(expected, state, { ...row, channel: row.channel }, ticket);
            }
        });
    }

    function listen(name: Signal, received: (payload: unknown) => void) {
        const signal = gateway?.[name];
        if (signal != null) hook(signal, {
            after(payload, ok) {
                if (ok && active && (name === "ready" || (readyAccount && settings.voiceJoinMessagesEnabled))) received(payload);
            }
        });
    }
    listen("ready", value => {
        refresh();
        readyAccount = undefined;
        const id = object(object(value)?.user)?.id;
        try { if (isSnowflake(id) && where().currentUserId === id && (selectedAccount === undefined || selectedAccount === id)) readyAccount = id; }
        catch { }
    });
    listen("guildCreate", value => {
        const event = object(value);
        const guild = event?.id;
        if (!isSnowflake(guild)) return;
        if (event?.unavailable === true) { session?.guilds.delete(guild); return; }
        const baseline = states(event?.voice_states, guild);
        if (!baseline || baseline.some(row => row.channel === null)) { session?.guilds.delete(guild); return; }
        observe((expected, friend) => {
            if (!expected.guilds.has(guild) && expected.guilds.size >= maxGuilds) return;
            expected.guilds.set(guild, {
                self: baseline.find(row => row.user === expected.dm.accountId)?.channel ?? null,
                friend: baseline.find(row => row.user === friend)?.channel ?? null
            });
        });
    });
    listen("guildDelete", value => {
        const guild = object(value)?.id;
        if (isSnowflake(guild)) session?.guilds.delete(guild);
    });
    listen("voiceStateUpdate", value => {
        const row = voice(value);
        if (row) observeChanges([row]);
    });
    listen("voiceStateUpdateBatch", value => {
        const batch = object(value);
        const guild = batch?.guild_id;
        if (guild != null && !isSnowflake(guild)) return;
        const values = states(Array.isArray(value) ? value : batch?.voice_states, guild ?? undefined);
        if (values) observeChanges(values);
        else if (isSnowflake(guild)) session?.guilds.delete(guild);
        else refresh();
    });
    host.onAccountSwitch(accountId => { selectedAccount = accountId; readyAccount = undefined; refresh(); });
    host.onUnload(() => { active = false; readyAccount = undefined; refresh(); });

    return { title: "VoiceJoinMessages", description: "Signale les arrivées vocales vérifiées de l’ami dont le DM est affiché.", refresh };
}
