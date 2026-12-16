/*
 * Midnightcord port of LastSeen.
 * Copyright (c) 2024 contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    logCacheDocument, logCacheKey, logScopeArgs, messageLogCacheRetryMs, nonVisibleLogMessageFlags,
    sameLogScope, verifiedLogChannel, type MessageLogScope, type MessageLogStores
} from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { vcNarratorRoomSql } from "./vc-narrator.mts";

type Language = "en" | "fr";
type Place = { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
type User = { id?: unknown; bot?: unknown; };
type ChannelEvent = { guild_id?: unknown; channel_id?: unknown; };
type Message = ChannelEvent & { id?: unknown; author?: User; };
type MemberEvent = ChannelEvent & { user_id?: unknown; member?: { user?: User; }; };
type Typing = MemberEvent & { timestamp?: unknown; };
type Reaction = MemberEvent & { message_id?: unknown; };
type Presence = { guild_id?: unknown; user?: User; status?: unknown; };
type Ready = { user?: User; session_id?: unknown; };
type Voice = { user_id?: unknown; guild_id?: unknown; channel_id?: unknown; session_id?: unknown; member?: { user?: User; }; };
type VoiceBatch = Voice[] | { voice_states?: Voice[]; };
type Status = "online" | "idle" | "dnd" | "offline";
type Activity = { at: number; kind?: "typing" | "reaction" | "presence" | "voice"; };
type Profile = { userId?: string | null; currentUserId?: string | null; };
type UserMenu = Profile & { target: string; id: string; };
type MenuPlace = { accountId: string; guildId: string | null; channelId: string | null; };
type MenuSelection = MenuPlace & { userId: string; };
type ActivityPage = { revoke(): void; };
type Preview = { selection: MenuSelection; page?: ActivityPage; };
type Entry = { user: string; } & Activity;
type Book = { account: string; entries: Map<string, Activity>; };
type PresenceChange = { user: string; status: Status; at: number; };
type Call = { scope: MessageLogScope; session: string; };
type VoiceParticipation = { call: Call; session: string; inside: boolean; };
type Pending = { presence?: PresenceChange; queued?: PresenceChange; voice?: VoiceParticipation; };
type Preferences = { enabled?: boolean; language?: Language; };

interface Host {
    settings: { define(schema: {
        lastSeenEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        lastSeenLanguage: { type: "select"; title: string; default: Language; options: { value: Language; label: string; }[]; onChange(): void; };
        lastSeenClear: { type: "button"; title: string; onPress(): void; };
    }): { readonly lastSeenEnabled: boolean; readonly lastSeenLanguage: Language; }; };
    gateway?: {
        messageCreate?: unknown; typingStart?: unknown; messageReactionAdd?: unknown; presenceUpdate?: unknown;
        ready?: unknown; voiceStateUpdate?: unknown; voiceStateUpdateBatch?: unknown;
    };
    hook?<Payload>(signal: unknown, handler: { after(payload: Payload, ok: boolean): void; }): void;
    stores?: MessageLogStores;
    storage?: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void; delete(key: string): void; };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        currentPlace?(): Place;
        addProfileSection?(section: { title: string; render(profile: Profile): string | null; }): () => void;
        supportsRevocablePageOnClose?: true;
        addMenuAction?(options: { target: "user"; label: string; visible(context: UserMenu): boolean; onPress(context: UserMenu): void; }): () => void;
        openRevocablePage?(options: { title: string; sections: { type: "text"; text: string; }[]; onClose(): void; }): ActivityPage;
        toast?(text: string): void;
    };
}

const title = "Dernière activité visible";
const storagePrefix = "midnightcord.last-seen.v1:";
const lifetimeMs = 7 * 24 * 60 * 60 * 1000;
const writeIntervalMs = 60 * 1000;
const presenceLifetimeMs = 2 * writeIntervalMs;
const maxEntries = 128;
const maxPending = 8;
const visibleMessage = verifiedLogChannel + `, source AS (
    SELECT k, ${logCacheDocument} AS doc FROM messages WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), eligible AS (
    SELECT k FROM source WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?6
        AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
        AND (JSON_EXTRACT(doc, '$.guild_id') IS NULL OR CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT) = ?4)
        AND CAST(JSON_EXTRACT(doc, '$.author.id') AS TEXT) = ?7 AND ?7 <> ?1
        AND COALESCE(JSON_TYPE(doc, '$.author.bot'), 'false') = 'false'
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(doc, '$.webhook_id'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
)
SELECT CASE WHEN source.k IS NULL THEN 'absent' ELSE 'verified' END AS result
FROM scope LEFT JOIN source ON 1 = 1 LEFT JOIN eligible ON eligible.k = source.k
WHERE source.k IS NULL OR eligible.k IS NOT NULL LIMIT 1`;

const verifiedSubject = `, member AS (
    SELECT ${logCacheDocument} AS doc FROM members WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
), subject AS (
    SELECT 1 FROM member WHERE ?6 <> ?1
        AND (CAST(JSON_EXTRACT(doc, '$.user_id') AS TEXT) = ?6 OR CAST(JSON_EXTRACT(doc, '$.user.id') AS TEXT) = ?6)
        AND COALESCE(CAST(JSON_EXTRACT(doc, '$.user_id') AS TEXT), ?6) = ?6
        AND COALESCE(CAST(JSON_EXTRACT(doc, '$.user.id') AS TEXT), ?6) = ?6
        AND COALESCE(CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT), ?4) = ?4
        AND COALESCE(JSON_TYPE(doc, '$.user.bot'), 'false') = 'false'
)`;
const memberResult = `
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM member) THEN 'absent'
            WHEN EXISTS (SELECT 1 FROM subject) THEN 'verified' END AS result
FROM scope LIMIT 1`;
const memberActivity = verifiedLogChannel + verifiedSubject + memberResult;
const voiceActivity = `WITH scope AS (${vcNarratorRoomSql})` + verifiedSubject + memberResult;
const reactionActivity = verifiedLogChannel + verifiedSubject + `, reaction_target AS (
    SELECT ${logCacheDocument} AS doc FROM messages WHERE k = ?7 AND EXISTS (SELECT 1 FROM scope)
), readable AS (
    SELECT 1 FROM reaction_target WHERE CAST(JSON_EXTRACT(doc, '$.id') AS TEXT) = ?8
        AND CAST(JSON_EXTRACT(doc, '$.channel_id') AS TEXT) = ?3
        AND COALESCE(CAST(JSON_EXTRACT(doc, '$.guild_id') AS TEXT), ?4) = ?4
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (0, 19)
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'null') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${nonVisibleLogMessageFlags}) = 0))
)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM member) OR NOT EXISTS (SELECT 1 FROM reaction_target) THEN 'absent'
            WHEN EXISTS (SELECT 1 FROM subject) AND EXISTS (SELECT 1 FROM readable) THEN 'verified' END AS result
FROM scope LIMIT 1`;

const descriptionByKind = {
    message: { fr: "message dans un salon consulté", en: "message in an open channel" },
    typing: { fr: "saisie dans un salon consulté", en: "typing in an open channel" },
    reaction: { fr: "réaction dans un salon consulté", en: "reaction in an open channel" },
    presence: { fr: "statut observé sur le serveur consulté", en: "presence observed in the open server" },
    voice: { fr: "activité dans le salon vocal rejoint", en: "activity in a joined voice channel" }
};
const statusLabels = {
    online: { fr: "En ligne", en: "Online" },
    idle: { fr: "Inactif", en: "Idle" },
    dnd: { fr: "Ne pas déranger", en: "Do Not Disturb" }
};

function usable(at: unknown, now: number): at is number {
    return typeof at === "number" && Number.isSafeInteger(at) && at <= now && at > now - lifetimeMs;
}

function validSession(value: unknown): value is string {
    return typeof value === "string" && /^[!-~]{1,128}(?![\s\S])/u.test(value);
}

function readEntries(value: unknown, account: string, now: number) {
    const entries = new Map<string, Activity>();
    if (!Array.isArray(value) || value.length > maxEntries) return entries;
    for (const entry of value as Partial<Entry>[]) {
        if (!isSnowflake(entry?.user) || entry.user === account || !usable(entry.at, now)
            || (entries.get(entry.user)?.at ?? 0) >= entry.at) continue;
        const { at, kind } = entry;
        if (kind === undefined || kind === "typing" || kind === "reaction" || kind === "presence" || kind === "voice")
            entries.set(entry.user, { at, ...(kind && { kind }) });
    }
    return entries;
}

function formatSeen({ at, kind }: Activity, current: number, language: Language) {
    const date = new Date(at);
    const now = new Date(current);
    const yesterday = new Date(current);
    yesterday.setDate(yesterday.getDate() - 1);
    const separator = language === "fr" ? " à " : " at ";
    const day = date.toDateString();
    const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(value => String(value).padStart(2, "0")).join(":");
    const dateText = day === now.toDateString() ? (language === "fr" ? "Aujourd’hui" : "Today")
        : day === yesterday.toDateString() ? (language === "fr" ? "Hier" : "Yesterday")
            : [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, "0")).join("-");
    return dateText + separator + time + " (" + descriptionByKind[kind ?? "message"][language] + ")";
}

function sameMenuPlace(current: MenuPlace | undefined, previous: MenuPlace) {
    return current?.accountId === previous.accountId && current.channelId === previous.channelId && current.guildId === previous.guildId;
}

export function registerLastSeen(host: Host, preferences: Preferences = {}, now = Date.now) {
    const { gateway, ui, stores, storage } = host;
    const wait = host.sleep?.bind(host);
    const addSection = typeof ui.addProfileSection === "function" ? ui.addProfileSection.bind(ui) : undefined;
    const open = wait && ui.supportsRevocablePageOnClose === true && typeof ui.openRevocablePage === "function"
        ? ui.openRevocablePage.bind(ui) : undefined;
    const addAction = open && typeof ui.addMenuAction === "function" ? ui.addMenuAction.bind(ui) : undefined;
    if (!gateway?.messageCreate || typeof host.hook !== "function" || typeof stores?.sql !== "function"
        || typeof storage?.get !== "function" || typeof storage.set !== "function" || typeof storage.delete !== "function"
        || (!addSection && !addAction) || typeof ui.currentPlace !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const sql = stores.sql.bind(stores);
    const currentPlace = ui.currentPlace.bind(ui);
    const pending = new Map<string, Pending>();
    const observedPresence = new Map<string, PresenceChange & { scope: MessageLogScope; }>();
    const voicePeers = new Map<string, string>();
    let active = true;
    let account: string | null | undefined;
    let book: Book | undefined;
    let ready: { account: string; session: string; } | undefined;
    let call: Call | undefined;
    let offered: MenuSelection | undefined;
    let preview: Preview | undefined;
    const settings = host.settings.define({
        lastSeenEnabled: { type: "switch", title: "Afficher la dernière activité observée", default: preferences.enabled === true, onChange: reset },
        lastSeenLanguage: {
            type: "select", title: "Langue de la dernière activité", default: preferences.language === "fr" ? "fr" : "en",
            options: [{ value: "en", label: "English" }, { value: "fr", label: "Français" }],
            onChange: closePreview
        },
        lastSeenClear: { type: "button", title: "Effacer mes dernières activités observées", onPress: clear }
    });

    function place() {
        if (!active) return;
        try {
            const value = currentPlace();
            if (isSnowflake(value.currentUserId) && (account === undefined || account === value.currentUserId))
                return { ...value, currentUserId: value.currentUserId };
        } catch { }
    }

    function currentScope(): MessageLogScope | undefined {
        const selected = settings.lastSeenEnabled === true ? place() : undefined;
        if (selected && isSnowflake(selected.guildId) && isSnowflake(selected.channelId))
            return { accountId: selected.currentUserId, guildId: selected.guildId, channelId: selected.channelId };
    }

    function reset() {
        offered = undefined;
        closePreview();
        pending.clear();
        observedPresence.clear();
        voicePeers.clear();
        book = undefined;
    }

    function clearCall() {
        call = undefined;
        voicePeers.clear();
    }

    function clear() {
        const selected = place();
        if (!selected || !storage) return;
        reset();
        try {
            storage.delete(storagePrefix + selected.currentUserId);
            ui.toast?.("Dernières activités effacées sur cet appareil.");
        } catch { ui.toast?.("Impossible d’effacer les dernières activités."); }
    }

    function entries(accountId: string, current: number) {
        if (book?.account === accountId) return book.entries;
        const loaded = readEntries(storage?.get(storagePrefix + accountId), accountId, current);
        book = { account: accountId, entries: loaded };
        return loaded;
    }

    async function record(scope: MessageLogScope, user: string, activity: Activity, query: string, tail: string[], request: Pending) {
        const current = () => pending.get(user) === request && sameLogScope(scope, currentScope())
            && (!request.voice || request.voice.call === call);
        const args = logScopeArgs(scope);
        if (!args) return;
        args.push(...tail);
        try {
            let rows = await sql<{ result?: unknown; }>(query, ...args);
            if (!current()) return;
            if (wait && rows.length === 1 && rows[0].result === "absent") {
                await wait(messageLogCacheRetryMs);
                if (!current()) return;
                rows = await sql(query, ...args);
            }
            if (!current() || rows.length !== 1 || rows[0].result !== "verified") return;
            const currentTime = now();
            if (!usable(activity.at, currentTime)) return;
            if (request.voice) {
                if (!request.voice.inside) voicePeers.delete(user);
                else {
                    if (!voicePeers.has(user) && voicePeers.size === maxEntries) {
                        const oldest = voicePeers.keys().next().value;
                        if (oldest !== undefined) voicePeers.delete(oldest);
                    }
                    voicePeers.set(user, request.voice.session);
                }
            }
            if (request.presence) {
                observedPresence.delete(user);
                observedPresence.set(user, { ...request.presence, scope });
                if (observedPresence.size > maxEntries) {
                    const oldest = observedPresence.keys().next().value;
                    if (oldest !== undefined) observedPresence.delete(oldest);
                }
            }
            const observed = new Map(entries(scope.accountId, currentTime));
            const previousAt = observed.get(user)?.at ?? 0;
            if (previousAt >= activity.at || (request.voice?.inside && activity.at - previousAt < writeIntervalMs)) return;
            observed.set(user, activity);
            const data = [...observed].filter(([, value]) => usable(value.at, currentTime))
                .sort((left, right) => right[1].at - left[1].at).slice(0, maxEntries);
            if (!current()) return;
            storage?.set(storagePrefix + scope.accountId, data.map(([user, value]) => ({ user, ...value })));
            book = { account: scope.accountId, entries: new Map(data) };
        } catch { } finally {
            if (pending.get(user) === request) {
                pending.delete(user);
                if (request.queued && sameLogScope(scope, currentScope())) queuePresence(scope, request.queued);
            }
        }
    }

    function schedule(scope: MessageLogScope, user: string, activity: Activity, query: string, tail: string[], request: Pending = {}) {
        const waiting = pending.get(user);
        if (waiting) {
            if (request.presence) waiting.queued = request.presence;
            return;
        }
        if (pending.size >= maxPending) return;
        try {
            const old = entries(scope.accountId, activity.at).get(user);
            const ordinaryUpdate = !request.presence && !request.voice;
            const knownVoicePeer = request.voice?.inside === true && voicePeers.get(user) === request.voice.session;
            if ((ordinaryUpdate || knownVoicePeer) && old && activity.at - old.at < writeIntervalMs) return;
        } catch { return; }
        pending.set(user, request);
        void record(scope, user, activity, query, tail, request);
    }

    function queuePresence(scope: MessageLogScope, change: PresenceChange) {
        const previous = observedPresence.get(change.user);
        if (previous?.status === change.status && sameLogScope(previous.scope, scope) && change.at - previous.at < writeIntervalMs) return;
        schedule(scope, change.user, { at: change.at, kind: "presence" }, memberActivity,
            [logCacheKey(scope.guildId, change.user), change.user], { presence: change });
    }

    function eventScope(event: ChannelEvent | undefined, user: unknown) {
        const scope = currentScope();
        if (scope && isSnowflake(user) && user !== scope.accountId && event?.guild_id === scope.guildId && event?.channel_id === scope.channelId)
            return { scope, user };
    }

    function renderActivity({ userId, currentUserId }: Profile) {
        const selected = settings.lastSeenEnabled === true ? place() : undefined;
        if (!selected || (currentUserId != null && currentUserId !== selected.currentUserId)
            || !isSnowflake(userId) || userId === selected.currentUserId) return null;
        const current = now();
        const language = settings.lastSeenLanguage === "fr" ? "fr" : "en";
        try {
            const presence = observedPresence.get(userId);
            if (!pending.get(userId)?.presence && !pending.get(userId)?.queued && presence && presence.status !== "offline"
                && sameLogScope(presence.scope, currentScope()) && current >= presence.at && current - presence.at < presenceLifetimeMs)
                return statusLabels[presence.status][language] + " (" + descriptionByKind.presence[language] + ")";
            const found = entries(selected.currentUserId, current).get(userId);
            return found && usable(found.at, current) ? formatSeen(found, current, language) : null;
        } catch { return null; }
    }

    function closePreview() {
        const previous = preview;
        preview = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function menuPlace(): MenuPlace | undefined {
        const selected = settings.lastSeenEnabled === true ? place() : undefined;
        if (!selected) return;
        const { currentUserId: accountId, guildId, channelId } = selected;
        if ((isSnowflake(channelId) && (guildId === null || isSnowflake(guildId))) || (channelId === null && guildId === null))
            return { accountId, guildId, channelId };
    }

    function menuSelection(context: UserMenu): MenuSelection | undefined {
        const selected = menuPlace();
        const { id, userId, currentUserId } = context;
        if (selected && context.target === "user" && id === userId && isSnowflake(userId)
            && userId !== selected.accountId && currentUserId === selected.accountId) return { ...selected, userId };
    }

    async function watchPreview(shown: Preview, sleep: (milliseconds: number) => Promise<void>) {
        try {
            while (preview === shown && sameMenuPlace(menuPlace(), shown.selection)) await sleep(1_000);
        } catch { }
        if (preview === shown) closePreview();
    }

    const removeSection = addSection?.({ title, render: renderActivity });
    const removeAction = addAction && open && wait && addAction({
        target: "user", label: title,
        visible(context) {
            offered = menuSelection(context);
            return offered !== undefined;
        },
        onPress(context) {
            const selection = offered;
            offered = undefined;
            const clicked = menuSelection(context);
            if (!selection || clicked?.userId !== selection.userId || !sameMenuPlace(clicked, selection)) return;
            closePreview();
            const shown: Preview = preview = { selection };
            const { userId, accountId } = selection;
            const text = renderActivity({ userId, currentUserId: accountId });
            if (preview !== shown) return;
            if (!sameMenuPlace(menuPlace(), selection)) { closePreview(); return; }
            try {
                const page = open({
                    title, sections: [{ type: "text", text: text ?? "Aucune activité observée pour cet utilisateur." }],
                    onClose() { if (preview === shown) closePreview(); }
                });
                if (preview === shown && sameMenuPlace(menuPlace(), selection)) {
                    shown.page = page;
                    void watchPreview(shown, wait);
                } else page.revoke();
            } catch {
                if (preview === shown) closePreview();
            }
        }
    });
    host.hook<Message>(gateway.messageCreate, {
        after(message, ok) {
            if (ok !== true || !isSnowflake(message?.id) || message.author?.bot === true) return;
            const selected = eventScope(message, message.author?.id);
            if (selected) schedule(selected.scope, selected.user, { at: now() }, visibleMessage,
                [logCacheKey(selected.scope.channelId, message.id), message.id, selected.user]);
        }
    });

    function hookIfAvailable<Payload>(signal: unknown, after: (payload: Payload) => void) {
        if (signal == null) return;
        try { host.hook?.<Payload>(signal, { after(payload, ok) { if (ok === true) after(payload); } }); } catch { }
    }

    function memberScope(event: MemberEvent) {
        const selected = eventScope(event, event?.user_id);
        const identity = event?.member?.user;
        if (selected && (identity == null || (identity.id === selected.user && identity.bot !== true))) return selected;
    }

    hookIfAvailable<Typing>(gateway.typingStart, event => {
        const selected = memberScope(event);
        const at = now();
        if (!selected || typeof event.timestamp !== "number" || !Number.isSafeInteger(event.timestamp)
            || Math.abs(at - event.timestamp * 1000) > writeIntervalMs) return;
        schedule(selected.scope, selected.user, { at, kind: "typing" }, memberActivity,
            [logCacheKey(selected.scope.guildId, selected.user), selected.user]);
    });
    hookIfAvailable<Reaction>(gateway.messageReactionAdd, event => {
        const selected = memberScope(event);
        if (!selected || !isSnowflake(event.message_id)) return;
        schedule(selected.scope, selected.user, { at: now(), kind: "reaction" }, reactionActivity,
            [logCacheKey(selected.scope.guildId, selected.user), selected.user,
                logCacheKey(selected.scope.channelId, event.message_id), event.message_id]);
    });
    hookIfAvailable<Presence>(gateway.presenceUpdate, event => {
        const scope = currentScope();
        const user = event?.user?.id;
        const status = event?.status;
        if (scope && event.guild_id === scope.guildId && isSnowflake(user) && user !== scope.accountId && event.user?.bot !== true
            && (status === "online" || status === "idle" || status === "dnd" || status === "offline"))
            queuePresence(scope, { user, status, at: now() });
    });

    function observeVoice(states: Voice[]) {
        const selected = place();
        if (!selected || ready?.account !== selected.currentUserId) return;
        const self = states.filter(state => state?.user_id === selected.currentUserId);
        const currentVoice = self[0];
        if (currentVoice) {
            const { guild_id: guildId, channel_id: channelId, session_id: session } = currentVoice;
            if (self.length !== 1 || !isSnowflake(guildId) || !isSnowflake(channelId) || !validSession(session)) clearCall();
            else {
                const scope = { accountId: selected.currentUserId, guildId, channelId };
                if (call?.session !== session || !sameLogScope(scope, call.scope)) {
                    clearCall();
                    call = { scope, session };
                }
            }
        }
        const expected = call;
        if (!expected || !sameLogScope(expected.scope, currentScope())) return;
        const received = new Map<string, Voice | null>();
        for (const state of states) {
            const id = state?.user_id;
            if (isSnowflake(id) && id !== expected.scope.accountId) received.set(id, received.has(id) ? null : state);
        }
        for (const [user, state] of received) {
            if (!state || state.guild_id !== expected.scope.guildId || !validSession(state.session_id)
                || (state.channel_id !== null && !isSnowflake(state.channel_id))) continue;
            const identity = state.member?.user;
            if (identity != null && (identity.id !== user || identity.bot === true)) continue;
            const inside = state.channel_id === expected.scope.channelId;
            if (!inside && voicePeers.get(user) !== state.session_id) continue;
            schedule(expected.scope, user, { at: now(), kind: "voice" }, voiceActivity, [logCacheKey(expected.scope.guildId, user), user],
                { voice: { call: expected, session: state.session_id, inside } });
        }
    }

    if (gateway.ready != null && gateway.voiceStateUpdate != null) {
        hookIfAvailable<Ready>(gateway.ready, event => {
            const selected = place();
            if (!selected || event?.user?.id !== selected.currentUserId || !validSession(event.session_id)) return;
            if (ready?.account !== selected.currentUserId || ready.session !== event.session_id) clearCall();
            ready = { account: selected.currentUserId, session: event.session_id };
        });
        hookIfAvailable<Voice>(gateway.voiceStateUpdate, event => observeVoice([event]));
        hookIfAvailable<VoiceBatch>(gateway.voiceStateUpdateBatch, event => {
            const states = Array.isArray(event) ? event : event?.voice_states;
            if (Array.isArray(states) && states.length <= maxEntries) observeVoice(states);
        });
    }
    host.onAccountSwitch(next => { account = next; ready = undefined; clearCall(); reset(); });
    host.onUnload(() => {
        active = false;
        ready = undefined;
        clearCall();
        reset();
        try { removeSection?.(); } catch { }
        try { removeAction?.(); } catch { }
    });

    return {
        title,
        description: "Affiche les dernières activités vérifiées dans les salons consultés.",
        buttons: [{ label: "Effacer mes dernières activités observées", onPress: clear }]
    };
}
