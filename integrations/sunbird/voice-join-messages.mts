/*
 * Midnightcord port of VoiceJoinMessages by Sqaaakoi and thororen.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { logCacheDocument, logCacheKey, logScopeArgs, type MessageLogPlace, type MessageLogStores, sameLogScope,
    verifiedPrivateLogChannel, verifiedVoiceOrStageLogChannel } from "./message-log-cache-scope.mts";
import { type CachedChannelPermissions, cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields,
    effectiveCachedPermissions } from "./message-logger-library-cache.mts";
import { isSnowflake, maxVoiceJoinListLength, parseVoiceJoinFriends } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Text = { type: "text"; title: string; default: string; maxLength: number; onChange(): void; };
type Settings = {
    voiceJoinMessagesEnabled: Switch;
    voiceJoinMessagesInline?: Switch;
    voiceJoinMessagesRecent?: Switch;
    voiceJoinMessagesSameRoom: Switch;
    voiceJoinMessagesShowMembers: Switch;
    voiceJoinMessagesShowMemberCount: Switch;
    voiceJoinMessagesAllowed: Text;
    voiceJoinMessagesIgnored: Text;
};
type Values = {
    readonly voiceJoinMessagesEnabled: boolean;
    readonly voiceJoinMessagesInline?: boolean;
    readonly voiceJoinMessagesRecent?: boolean;
    readonly voiceJoinMessagesSameRoom: boolean;
    readonly voiceJoinMessagesShowMembers: boolean;
    readonly voiceJoinMessagesShowMemberCount: boolean;
    readonly voiceJoinMessagesAllowed: string;
    readonly voiceJoinMessagesIgnored: string;
};
type Defaults = {
    enabled?: boolean;
    friendDirectMessages?: boolean;
    friendDirectMessagesSelf?: boolean;
    friendDirectMessagesShowMembers?: boolean;
    friendDirectMessagesShowMemberCount?: boolean;
    allowedFriends?: string;
    ignoredFriends?: string;
};
type Signal = "ready" | "guildCreate" | "guildDelete" | "voiceStateUpdate" | "voiceStateUpdateBatch";
interface Host {
    settings: { define(schema: Settings): Values; };
    messages?: { addLocal?(channel: string, text: string, options: { author: string; }): string; };
    stores?: MessageLogStores;
    gateway?: Partial<Record<Signal, unknown>>;
    hook?(signal: unknown, handler: { after(payload: unknown, ok: boolean): void; }): void;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        toast?(text: string): void;
    };
}

type PrivateDm = MessageLogPlace & { guildId: null; };
type Voice = { user: string; channel: string | null; guild: string; };
type VoiceWitness = { friend?: string | null; self?: string | null; pending?: object; roster?: Map<string, string>; };
type Arrival = Voice & { channel: string; };
type DeferredGuild = Pick<VoiceWitness, "self" | "roster"> & { tracked: Map<string, string | null>; };
type DeferredInbox = {
    account: string;
    friends: Set<string>;
    guilds: Map<string, DeferredGuild>;
    waiting: Map<string, Arrival & { time: number; }>;
    watching: boolean;
};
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
const maxNames = 4;
const arrivalLifetime = 5 * 60_000;
const viewChannel = 1n << 10n;
const peerSql = verifiedPrivateLogChannel + ', dm_peer AS ('
    + " SELECT JSON_EXTRACT(doc, '$.recipients[0].id') AS id,"
    + " JSON_EXTRACT(doc, '$.recipients[0].global_name') AS globalName,"
    + " JSON_EXTRACT(doc, '$.recipients[0].username') AS username FROM channel"
    + " WHERE EXISTS (SELECT 1 FROM scope) AND JSON_EXTRACT(doc, '$.type') = 1"
    + " AND JSON_TYPE(doc, '$.recipients') = 'array' AND JSON_ARRAY_LENGTH(doc, '$.recipients') = 1"
    + " AND JSON_TYPE(doc, '$.recipients[0].id') = 'text'"
    + " AND JSON_EXTRACT(doc, '$.recipients[0].id') <> ?1"
    + " AND COALESCE(JSON_TYPE(doc, '$.recipients[0].deleted'), 'null') IN ('null', 'false')"
    + " AND COALESCE(JSON_TYPE(doc, '$.recipients[0].deleted_at'), 'null') = 'null'"
    + " AND COALESCE(JSON_TYPE(doc, '$.recipients[0].redacted'), 'null') IN ('null', 'false')"
    + " AND COALESCE(JSON_TYPE(doc, '$.recipients[0].unavailable'), 'null') IN ('null', 'false')"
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

function cachedName(path: string, alias: string) {
    return "CASE WHEN JSON_TYPE(doc, '$." + path + "') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$." + path +
        "')) <= 128 THEN JSON_EXTRACT(doc, '$." + path + "') END AS " + alias;
}

const roomSql = verifiedVoiceOrStageLogChannel + cachePermissionSources + ", verified_friend AS (" + dmInRoomSql + ")\n"
    + ", member_names AS (SELECT value AS id, " + logCacheDocument + " AS doc"
    + " FROM JSON_EACH(?11) JOIN members ON members.k = ?5 || ':' || SUBSTR('00000000000000000000' || value, -20)"
    + " WHERE JSON_EACH.type = 'text' AND EXISTS (SELECT 1 FROM verified_friend))"
    + ", verified_names AS (SELECT id, " + cachedName("nick", "nick") + ", " + cachedName("user.global_name", "globalName")
    + ", " + cachedName("user.username", "username") + " FROM member_names"
    + " WHERE COALESCE(JSON_EXTRACT(doc, '$.user_id'), JSON_EXTRACT(doc, '$.user.id')) = id"
    + " AND COALESCE(JSON_EXTRACT(doc, '$.user_id'), id) = id AND COALESCE(JSON_EXTRACT(doc, '$.user.id'), id) = id"
    + " AND COALESCE(JSON_EXTRACT(doc, '$.guild_id'), ?4) = ?4"
    + " AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')"
    + " AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'"
    + " AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')"
    + " AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null', 'false'))"
    + "SELECT " + cachedChannelPermissionFields + ", JSON_EXTRACT(channel.doc, '$.type') AS roomType, "
    + "CASE WHEN JSON_TYPE(channel.doc, '$.name') = 'text'"
    + " THEN SUBSTR(JSON_EXTRACT(channel.doc, '$.name'), 1, 100) END AS roomName, "
    + " (SELECT globalName FROM verified_friend) AS globalName, (SELECT username FROM verified_friend) AS username, "
    + " (SELECT JSON_GROUP_ARRAY(JSON_OBJECT('id', id, 'nick', nick, 'globalName', globalName, 'username', username))"
    + " FROM verified_names) AS participantNames "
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

function participantsInRoom(state: VoiceWitness, joined: Voice & { channel: string; }) {
    if (!state.roster || state.roster.get(joined.user) !== joined.channel) return;
    const participants = new Set<string>();
    for (const [user, channel] of state.roster) {
        if (channel === joined.channel && user !== joined.user) participants.add(user);
    }
    return participants;
}

function participantLabels(value: unknown, ids: string[]) {
    if (typeof value !== "string" || value.length > 4200 || !ids.length) return [];
    let rows: unknown;
    try { rows = JSON.parse(value); } catch { return []; }
    if (!Array.isArray(rows) || rows.length > ids.length) return [];
    const names = new Map<string, string>();
    for (const value of rows) {
        const row = object(value);
        if (!isSnowflake(row?.id) || !ids.includes(row.id) || names.has(row.id)) return [];
        const name = safeProfileName(row.nick) || safeProfileName(row.globalName) || safeProfileName(row.username);
        if (name) names.set(row.id, [...name].slice(0, 32).join(""));
    }
    return ids.flatMap(id => names.get(id) ?? []);
}

function participantSummary(count: number, labels: string[], showCount: boolean) {
    if (count === 0) return " Personne d’autre dans ce salon.";
    const members = labels.join(", ");
    if (showCount) return " Avec " + count + (count === 1 ? " autre personne" : " autres personnes")
        + (members ? " (" + members + (labels.length < count ? ", …" : "") + ")." : ".");
    return members ? " Avec " + members + (labels.length < count ? " et d’autres personnes." : ".") : "";
}

// Unlike plain toasts, local messages pass through Discord's Markdown parser.
// Avoid turning a nickname into a mention, disguised link or formatting instruction.
function plainLabel(raw: string) {
    return raw.replace(/([\\`*_~|[\]<>])/gu, "\\$1")
        .replace(/([@.:])/gu, "$1\u200b");
}

export function registerVoiceJoinMessages(host: Host, defaults: Defaults = {}, now = Date.now) {
    const { ui, gateway, stores } = host;
    const addLocal = host.messages?.addLocal?.bind(host.messages);
    if (gateway?.ready == null || gateway.guildCreate == null || gateway.guildDelete == null || gateway.voiceStateUpdate == null
        || typeof host.hook !== "function" || typeof stores?.sql !== "function" || typeof ui.currentPlace !== "function"
        || (!addLocal && typeof ui.toast !== "function") || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const toast = ui.toast?.bind(ui);
    const hook = host.hook.bind(host);
    const sql = stores.sql.bind(stores);
    const sleep = host.sleep?.bind(host);
    let active = true;
    let selectedAccount: string | null | undefined;
    let readyAccount: string | undefined;
    let session: Session | undefined;
    let inbox: DeferredInbox | undefined;
    let detailsEpoch = 0;
    const allowedDefault = defaults.allowedFriends ?? "";
    const ignoredDefault = defaults.ignoredFriends ?? "";
    const settings = host.settings.define({
        voiceJoinMessagesEnabled: {
            type: "switch", title, default: defaults.enabled === true && defaults.friendDirectMessages !== false
                && !!parseVoiceJoinFriends(allowedDefault) && !!parseVoiceJoinFriends(ignoredDefault), onChange: refresh
        },
        ...(addLocal && toast && { voiceJoinMessagesInline: {
            type: "switch" as const, title: "Afficher les arrivées dans le MP ouvert, uniquement sur cet appareil", default: true,
            onChange: refresh
        } }),
        ...(sleep && { voiceJoinMessagesRecent: {
            type: "switch" as const, title: "Amis autorisés uniquement · signaler les arrivées des 5 dernières minutes à l’ouverture du MP",
            default: false, onChange: refresh
        } }),
        voiceJoinMessagesSameRoom: {
            type: "switch", title: "Afficher aussi les arrivées dans mon propre vocal", default: defaults.friendDirectMessagesSelf === true, onChange: refresh
        },
        voiceJoinMessagesShowMembers: {
            type: "switch", title: "Afficher les participants présents",
            default: defaults.friendDirectMessagesShowMembers !== false, onChange: updateDetails
        },
        voiceJoinMessagesShowMemberCount: {
            type: "switch", title: "Afficher le nombre de participants présents",
            default: defaults.friendDirectMessagesShowMemberCount === true, onChange: updateDetails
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

    function refresh() { session = undefined; inbox = undefined; }

    function wantsDetails() { return settings.voiceJoinMessagesShowMembers || settings.voiceJoinMessagesShowMemberCount; }

    function updateDetails() {
        detailsEpoch++;
        if (session && !wantsDetails()) {
            for (const voice of session.guilds.values()) voice.roster = undefined;
        }
        if (inbox && !wantsDetails()) {
            for (const voice of inbox.guilds.values()) voice.roster = undefined;
        }
    }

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

    async function notice(place: PrivateDm, state: VoiceWitness, joined: Arrival, valid: () => boolean) {
        const scope = { accountId: place.accountId, guildId: joined.guild, channelId: joined.channel };
        const args = logScopeArgs(scope);
        const dm = logScopeArgs(place, true);
        if (!args || !dm) return;
        const stillJoining = () => valid() && sameLogScope(place, foreground()) && (settings.voiceJoinMessagesSameRoom === true
                || (state.self !== undefined && state.self !== joined.channel));
        const detailsTicket = detailsEpoch;
        const roster = wantsDetails() ? participantsInRoom(state, joined) : undefined;
        const requestedNames = settings.voiceJoinMessagesShowMembers && roster ? [...roster].slice(0, maxNames) : [];
        try {
            const result = await sql<CachedChannelPermissions & {
                roomType: unknown; roomName: unknown; globalName: unknown; username: unknown; participantNames: unknown;
            }>(roomSql, ...args, scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId), ...dm.slice(1),
                joined.user, JSON.stringify(requestedNames));
            if (!stillJoining() || result.length !== 1 || !allowed(joined.user)) return;
            const [room] = result;
            const permission = effectiveCachedPermissions(scope, room);
            if (permission === undefined || !(permission & viewChannel) || (room.roomType !== 2 && room.roomType !== 13)) return;
            const roomName = safeProfileName(room.roomName);
            const friendName = safeProfileName(room.globalName) || safeProfileName(room.username) || "Ton ami";
            const latest = roster && participantsInRoom(state, joined);
            const unchanged = detailsEpoch === detailsTicket && roster && latest && latest.size === roster.size
                && [...latest].every(id => roster.has(id));
            const names = unchanged ? participantLabels(room.participantNames, requestedNames) : [];
            function announcement(format: (label: string) => string) {
                const details = unchanged && roster ? participantSummary(roster.size, names.map(format),
                    settings.voiceJoinMessagesShowMemberCount) : "";
                const destination = roomName ? "« " + format(roomName) + " »" : room.roomType === 13 ? "une scène" : "un salon vocal";
                return format(friendName) + " a rejoint " + destination + "." + details;
            }
            if (addLocal && settings.voiceJoinMessagesInline !== false) {
                try {
                    addLocal(place.channelId, announcement(plainLabel), { author: "Midnightcord · Vocal" });
                    return;
                } catch {
                    // Some desktop builds expose addLocal before MESSAGE_CREATE is available.
                    if (!stillJoining()) return;
                }
            }
            toast?.(announcement(label => label));
        } catch { }
    }

    // Keep an arrival in memory until its existing DM is actually on screen. The host can
    // drop local rows in unloaded conversations and has no account-targeted addLocal overload.
    function deferred() {
        if (!sleep || settings.voiceJoinMessagesRecent !== true || !readyAccount) return;
        try {
            if (where().currentUserId !== readyAccount) { refresh(); return; }
        } catch { refresh(); return; }
        if (inbox) return inbox;
        const only = parseVoiceJoinFriends(settings.voiceJoinMessagesAllowed);
        const ignored = parseVoiceJoinFriends(settings.voiceJoinMessagesIgnored);
        if (!only?.size || !ignored) return;
        const friends = new Set([...only].filter(id => id !== readyAccount && !ignored.has(id)));
        if (friends.size) return inbox = { account: readyAccount, friends, guilds: new Map(), waiting: new Map(), watching: false };
    }

    function clearGuild(guild: string) {
        session?.guilds.delete(guild);
        if (!inbox) return;
        inbox.guilds.delete(guild);
        for (const [user, arrival] of inbox.waiting) if (arrival.guild === guild) inbox.waiting.delete(user);
    }

    function fresh(time: number) {
        const age = now() - time;
        return age >= 0 && age < arrivalLifetime;
    }

    async function showWhenOpen(expected: DeferredInbox) {
        if (!sleep || expected.watching || !expected.waiting.size) return;
        expected.watching = true;
        let lastDm: string | undefined, friend: string | undefined;
        try {
            while (inbox === expected && expected.waiting.size) {
                if (where().currentUserId !== expected.account) return refresh();
                for (const [user, row] of expected.waiting) if (!fresh(row.time)) expected.waiting.delete(user);
                if (!expected.waiting.size) break;
                const dm = foreground();
                if (dm?.channelId !== lastDm) {
                    lastDm = dm?.channelId;
                    friend = dm && await readFriend(dm);
                }
                if (inbox !== expected) return;
                const arrival = friend && expected.waiting.get(friend);
                if (dm && arrival && sameLogScope(dm, foreground())) {
                    const state = expected.guilds.get(arrival.guild);
                    const valid = () => inbox === expected && expected.waiting.get(arrival.user) === arrival && fresh(arrival.time)
                        && state?.tracked.get(arrival.user) === arrival.channel;
                    if (state && valid()) await notice(dm, state, arrival, valid);
                    if (expected.waiting.get(arrival.user) === arrival) expected.waiting.delete(arrival.user);
                }
                if (expected.waiting.size && inbox === expected) await sleep(1_000);
            }
        } catch {
            if (inbox === expected) refresh();
        } finally { expected.watching = false; }
    }

    function applyRoster(state: VoiceWitness | undefined, row: Voice) {
        if (!state?.roster) return;
        if (row.channel === null) state.roster.delete(row.user);
        else if (state.roster.has(row.user) || state.roster.size < maxVoiceRows) state.roster.set(row.user, row.channel);
        else state.roster = undefined;
    }

    function trackArrivals(expected: DeferredInbox, values: Voice[]) {
        for (const row of values) {
            let state = expected.guilds.get(row.guild);
            if (!state && expected.guilds.size < maxGuilds && (expected.friends.has(row.user) || row.user === expected.account)) {
                expected.guilds.set(row.guild, state = { tracked: new Map() });
            }
            if (!state) continue;
            applyRoster(state, row);
            if (row.user === expected.account) state.self = row.channel;
        }
        for (const row of values) {
            if (!expected.friends.has(row.user)) continue;
            const state = expected.guilds.get(row.guild);
            if (!state || state.tracked.get(row.user) === row.channel) continue;
            const previous = state.tracked.get(row.user);
            state.tracked.set(row.user, row.channel);
            if (expected.waiting.get(row.user)?.guild === row.guild) expected.waiting.delete(row.user);
            if (previous !== null || !row.channel || (settings.voiceJoinMessagesSameRoom !== true
                && (state.self === undefined || state.self === row.channel))) continue;
            expected.waiting.set(row.user, { ...row, channel: row.channel, time: now() });
        }
        void showWhenOpen(expected);
    }

    function observeChanges(values: Voice[]) {
        const queue = deferred();
        if (queue) return trackArrivals(queue, values);
        observe((expected, friend) => {
            // Apply the whole batch before capturing any participants for an arrival.
            for (const row of values) {
                applyRoster(expected.guilds.get(row.guild), row);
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
                void notice(expected.dm, state, { ...row, channel: row.channel }, () => current(expected)
                    && expected.guilds.get(row.guild) === state && state.pending === ticket && state.friend === row.channel
                ).finally(() => { if (state.pending === ticket) state.pending = undefined; });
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
        if (event?.unavailable === true) return clearGuild(guild);
        const baseline = states(event?.voice_states, guild);
        if (!baseline || baseline.some(row => row.channel === null)) return clearGuild(guild);
        const queue = deferred();
        if (queue) {
            clearGuild(guild);
            if (queue.guilds.size >= maxGuilds) return;
            const roster = new Map(baseline.flatMap(({ user, channel }) => channel === null ? [] : [[user, channel]]));
            const tracked = new Map([...queue.friends].map(user => [user, roster.get(user) ?? null]));
            queue.guilds.set(guild, { tracked, self: roster.get(queue.account) ?? null, roster: wantsDetails() ? roster : undefined });
            return;
        }
        observe((expected, friend) => {
            if (!expected.guilds.has(guild) && expected.guilds.size >= maxGuilds) return;
            expected.guilds.set(guild, {
                self: baseline.find(row => row.user === expected.dm.accountId)?.channel ?? null,
                friend: baseline.find(row => row.user === friend)?.channel ?? null,
                roster: wantsDetails()
                    ? new Map(baseline.flatMap(({ user, channel }) => channel === null ? [] : [[user, channel]])) : undefined
            });
        });
    });
    listen("guildDelete", value => {
        const guild = object(value)?.id;
        if (isSnowflake(guild)) clearGuild(guild);
    });
    listen("voiceStateUpdate", value => {
        const row = voice(value);
        if (row) observeChanges([row]);
        else if (inbox) {
            const event = object(value);
            const guild = event?.guild_id;
            if (isSnowflake(guild)) clearGuild(guild);
            else if (!isSnowflake(event?.user_id) || inbox.friends.has(event.user_id) || event.user_id === inbox.account) refresh();
        } else if (session) {
            const event = object(value);
            const guild = event?.guild_id;
            if (isSnowflake(guild)) {
                const state = session.guilds.get(guild);
                if (state) state.roster = undefined;
                return;
            }
            // A partial event about a tracked participant or room can invalidate that snapshot.
            const user = event?.user_id;
            const channel = event?.channel_id;
            for (const state of session.guilds.values()) {
                if ((isSnowflake(user) && state.roster?.has(user))
                    || (isSnowflake(channel) && state.roster && [...state.roster.values()].includes(channel))) state.roster = undefined;
            }
        }
    });
    listen("voiceStateUpdateBatch", value => {
        const batch = object(value);
        const guild = batch?.guild_id;
        if (guild != null && !isSnowflake(guild)) return refresh();
        const values = states(Array.isArray(value) ? value : batch?.voice_states, guild ?? undefined);
        if (values) observeChanges(values);
        else if (isSnowflake(guild)) clearGuild(guild);
        else refresh();
    });
    host.onAccountSwitch(accountId => { selectedAccount = accountId; readyAccount = undefined; refresh(); });
    host.onUnload(() => { active = false; readyAccount = undefined; refresh(); });

    return { title: "VoiceJoinMessages", description: "Signale les arrivées vocales dans le MP de ton ami, avec un rappel facultatif à son ouverture.", refresh };
}
