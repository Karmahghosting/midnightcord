/*
 * Midnightcord port of the RandomVoice room picker.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createMemberVoiceCount, type MemberVoiceCountHost } from "./member-count-voice.mts";
import { logCacheKey, logScopeArgs, type MessageLogScope, sameLogScope, verifiedVoiceOrStageLogChannel } from "./message-log-cache-scope.mts";
import {
    cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, effectiveCachedPermissions, type CachedChannelPermissions
} from "./message-logger-library-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Setting = Switch | { type: "button"; title: string; onPress(): void; }
    | { type: "select"; title: string; default: string; options: { value: string; label: string; }[]; onChange(): void; }
    | { type: "slider"; title: string; default: number; min: number; max: number; step: number; onChange(): void; };
type Defaults = {
    enabled?: boolean; avoidStages?: boolean; avoidAfk?: boolean;
    UserAmount?: number; spacesLeft?: number; vcLimit?: number;
    UserAmountOperation?: string; spacesLeftOperation?: string; vcLimitOperation?: string; autoNavigate?: boolean;
};
type Remove = () => void;
type Request = { scope: MessageLogScope; started: number; stop?: Remove; };
type Room = CachedChannelPermissions & { kind: unknown; capacity: unknown; afk: unknown; };

interface Host extends Omit<MemberVoiceCountHost, "ui"> {
    discord?: { voice?(action: "join", channelId: string): Promise<void>; };
    settings: { define(schema: Record<string, Setting>): Readonly<Record<string, string | number | boolean>>; };
    ui: Omit<MemberVoiceCountHost["ui"], "currentPlace"> & {
        currentPlace?(): { currentUserId?: unknown; guildId?: unknown; channelId?: unknown; };
        addAccountButton?(button: { label: string; icon: string; onPress(): void; }): Remove;
        addShortcut?(options: { key: string; ctrl: true; shift: true; run(): void; }): Remove;
        openUrl?(url: string): void;
        toast?(message: string): void;
    };
}

const label = "Ouvrir un salon vocal au hasard";
const icon = '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" fill-rule="evenodd" d="M5 2h14a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V5a3 3 0 0 1 3-3Zm1 4h3v3H6Zm9 0h3v3h-3Zm-4.5 4.5h3v3h-3ZM6 15h3v3H6Zm9 0h3v3h-3Z"/></svg>';
const access = (1n << 10n) | (1n << 20n);
const maxRows = 256;
const deadline = 5_000;
const roomSql = verifiedVoiceOrStageLogChannel + cachePermissionSources + `
SELECT ${cachedChannelPermissionFields}, JSON_EXTRACT(channel.doc, '$.type') AS kind,
    COALESCE(JSON_EXTRACT(channel.doc, '$.user_limit'), 0) AS capacity,
    (SELECT COALESCE(JSON_EXTRACT(doc, '$.properties.afk_channel_id'), JSON_EXTRACT(doc, '$.afk_channel_id')) FROM guild_doc) AS afk
${cachePermissionChannel}
AND COALESCE(JSON_TYPE(channel.doc, '$.user_limit'), 'null') IN ('integer', 'null') LIMIT 1`;

// Classic stores the comparison sign with the configured threshold on the left.
const comparisons = [{ value: "<", label: "Plus de" }, { value: ">", label: "Moins de" }, { value: "==", label: "Exactement" }];
function matches(count: number, operation: unknown, limit: unknown) {
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0 || limit > 15) return false;
    return operation === "<" ? count > limit : operation === ">" ? count < limit : operation === "==" && count === limit;
}

export function registerRandomVoice(host: Host, defaults: Defaults = {}, random = Math.random, now = Date.now) {
    const { ui, stores } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addChannelDecoration !== "function" || typeof ui.openUrl !== "function"
        || !host.onAccountSwitch || !host.onUnload || !host.sleep || !stores?.sql) return;
    const roster = createMemberVoiceCount(host, enabled, false);
    if (!roster) return;
    const where = ui.currentPlace.bind(ui);
    const observe = ui.addChannelDecoration.bind(ui);
    const navigate = ui.openUrl.bind(ui);
    const sleep = host.sleep.bind(host);
    const sql = stores.sql.bind(stores);
    const voice = typeof host.discord?.voice === "function" ? host.discord.voice.bind(host.discord) : undefined;
    let account: string | null | undefined;
    let active = true;
    let request: Request | undefined;
    let button: Remove | undefined;
    let shortcut: Remove | undefined;

    function comparison(title: string, operation?: string): Setting {
        return { type: "select", title, options: comparisons, default: comparisons.find(item => item.value === operation)?.value ?? "<", onChange: cancel };
    }
    function threshold(title: string, amount: number | undefined, fallback: number, min = 0): Setting {
        return { type: "slider", title, min, max: 15, step: 1, onChange: cancel,
            default: typeof amount === "number" && Number.isInteger(amount) && amount >= min && amount <= 15 ? amount : fallback };
    }
    const settings = host.settings.define({
        randomVoiceEnabled: { type: "switch", title: "Tirage d’un salon vocal du serveur actif", default: defaults.enabled === true, onChange: refresh },
        randomVoicePick: { type: "button", title: label, onPress: pick },
        ...(voice && {
            randomVoiceJoin: { type: "switch" as const, title: "Rejoindre directement le salon tiré", default: true, onChange: cancel },
            randomVoiceNavigate: { type: "switch" as const, title: "Ouvrir aussi le salon après la connexion", default: defaults.autoNavigate === true, onChange: cancel }
        }),
        ...(ui.addShortcut && {
            randomVoiceShortcut: { type: "switch" as const, title: "Activer le raccourci dans Discord", default: false, onChange: refresh },
            randomVoiceShortcutKey: { type: "select" as const, title: "Raccourci pour ouvrir un vocal", default: "y",
                options: ["y", "j", "k"].map(value => ({ value, label: "Ctrl + Maj + " + value.toUpperCase() })), onChange: refresh }
        }),
        randomVoiceMembersOperation: comparison("Participants · comparaison", defaults.UserAmountOperation),
        randomVoiceMembers: threshold("Nombre de participants", defaults.UserAmount, 3),
        randomVoiceSpacesOperation: comparison("Places libres · comparaison", defaults.spacesLeftOperation),
        randomVoiceSpaces: threshold("Nombre de places libres", defaults.spacesLeft, 3),
        randomVoiceLimitOperation: comparison("Capacité · comparaison", defaults.vcLimitOperation),
        randomVoiceLimit: threshold("Capacité du salon", defaults.vcLimit, 5, 1),
        randomVoiceAvoidStages: { type: "switch", title: "Exclure les conférences", default: defaults.avoidStages === true, onChange: cancel },
        randomVoiceAvoidAfk: { type: "switch", title: "Exclure le salon des absents", default: defaults.avoidAfk === true, onChange: cancel }
    });

    function enabled() { return active && settings.randomVoiceEnabled === true; }
    function toast(message: string) { try { ui.toast?.(message); } catch { } }
    function foreground(): MessageLogScope | undefined {
        if (!enabled()) return;
        try {
            const { currentUserId, guildId, channelId } = where();
            if (isSnowflake(currentUserId) && isSnowflake(guildId) && isSnowflake(channelId)
                && (account === undefined || currentUserId === account)) return { accountId: currentUserId, guildId, channelId };
        } catch { }
    }
    function current(expected: Request) {
        const age = now() - expected.started;
        return request === expected && age >= 0 && age < deadline && sameLogScope(expected.scope, foreground());
    }
    function cancel() {
        const previous = request;
        request = undefined;
        try { previous?.stop?.(); } catch { }
    }

    function occupied(scope: MessageLogScope, id: string) {
        const state = roster?.occupancy(scope, id);
        if (state && !state.joined && state.count > 0 && matches(state.count, settings.randomVoiceMembersOperation, settings.randomVoiceMembers)) {
            return state.count;
        }
    }

    async function eligible(expected: Request, id: string) {
        const scope = { ...expected.scope, channelId: id };
        const args = logScopeArgs(scope);
        if (!args || !occupied(scope, id)) return false;
        const rows = await sql<Room>(roomSql, ...args, scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId));
        if (!current(expected) || rows.length !== 1) return false;
        const [room] = rows;
        if (room.kind !== 2 && !(room.kind === 13 && settings.randomVoiceAvoidStages === false)) return false;
        if (settings.randomVoiceAvoidAfk && room.afk !== null && (!isSnowflake(room.afk) || room.afk === id)) return false;
        if (typeof room.capacity !== "number" || !Number.isSafeInteger(room.capacity) || room.capacity < 0 || room.capacity > 10_000) return false;
        const rights = effectiveCachedPermissions(scope, room);
        if (rights === undefined || (rights & access) !== access) return false;
        const count = occupied(scope, id);
        // Classic uses 99 for comparison filters on unlimited rooms.
        const limit = room.capacity || 99;
        return !!count && (!room.capacity || count < room.capacity)
            && matches(limit, settings.randomVoiceLimitOperation, settings.randomVoiceLimit)
            && matches(limit - count, settings.randomVoiceSpacesOperation, settings.randomVoiceSpaces);
    }

    async function enter(guild: string, id: string) {
        const url = `discord://-/channels/${guild}/${id}`;
        if (!voice || settings.randomVoiceJoin !== true) return navigate(url);
        try {
            await voice("join", id);
        } catch {
            toast("Connexion directe indisponible, le salon est ouvert à la place.");
            return navigate(url);
        }
        if (settings.randomVoiceNavigate === true) navigate(url);
    }

    async function draw(expected: Request) {
        const ids = new Set<string>();
        try {
            const stop = observe({ side: "end", observeVisible: true, render({ currentUserId, channelId, visible }) {
                if (visible === true && currentUserId === expected.scope.accountId && isSnowflake(channelId)
                    && request === expected && ids.size < maxRows) ids.add(channelId);
                return null;
            } });
            expected.stop = stop;
            await sleep(250);
            if (!current(expected)) return;
            expected.stop = undefined;
            stop();
            // A random permutation makes the first eligible room uniform without querying every room in advance.
            const candidates = [...ids].filter(id => occupied(expected.scope, id));
            while (candidates.length && current(expected)) {
                const index = Math.floor(random() * candidates.length);
                const [id] = candidates.splice(index, 1);
                if (await eligible(expected, id) && current(expected)) {
                    await enter(expected.scope.guildId, id);
                    return;
                }
            }
            if (current(expected)) toast("Aucun salon vocal affiché ne correspond aux critères avec des places disponibles.");
        } catch {
            if (current(expected)) toast("Impossible de vérifier les salons vocaux du serveur.");
        } finally { if (request === expected) cancel(); }
    }

    function pick() {
        if (!enabled() || request) return;
        const scope = foreground();
        if (!scope) return toast("Ouvre un salon de serveur pour choisir un vocal au hasard.");
        void draw(request = { scope, started: now() });
    }

    function refresh() {
        cancel();
        roster?.refresh();
        if (!enabled()) {
            try { button?.(); } catch { }
            button = undefined;
        } else if (!button) {
            try { button = ui.addAccountButton?.({ label, icon, onPress: pick }); } catch { }
        }
        try { shortcut?.(); } catch { }
        shortcut = undefined;
        const key = settings.randomVoiceShortcutKey;
        if (enabled() && settings.randomVoiceShortcut === true && (key === "y" || key === "j" || key === "k")) {
            try {
                const handle = ui.addShortcut?.({ key, ctrl: true, shift: true, run() {
                    if (handle && shortcut === handle) pick();
                } });
                shortcut = handle;
            } catch { }
        }
    }

    host.onAccountSwitch(value => { account = isSnowflake(value) ? value : null; cancel(); });
    host.onUnload(() => { active = false; refresh(); });
    refresh();
    return { title: "RandomVoice", description: voice ? "Rejoint au hasard un vocal accessible du serveur actif." : "Ouvre au hasard un vocal accessible du serveur actif. Rejoins l’appel depuis Discord.",
        buttons: [{ label, onPress: pick }], refresh };
}
