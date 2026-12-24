/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, type MessageLogScope, type MessageLogStores, sameLogScope } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import type { ChannelNameFormatter } from "./clean-channel-name.mts";
import { createMemberVoiceCount, type MemberVoiceCountHost } from "./member-count-voice.mts";
import {
    cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, effectiveCachedPermissions, type CachedChannelPermissions
} from "./message-logger-library-cache.mts";

type Button = { label: string; onPress(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; initial: string; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Channel = { id: string; name: string; searchName: string; kind: 2 | 13; guildId: string; guildName?: string; };
type Row = { owner?: unknown; id?: unknown; name?: unknown; kind?: unknown; };
type RecentRow = Row & CachedChannelPermissions & { guildName: unknown; };
type Witness = { accountId: string; guildId: string; time: number; };
type Place = { currentUserId?: unknown; guildId?: unknown; channelId?: unknown; };
type GatewayChange = { guild_id?: unknown; id?: unknown; user?: { id?: unknown; }; };
type View = {
    scope: MessageLogScope;
    page?: Page;
    removeObservation?: () => void;
    channels: Channel[];
    query: string;
};

interface Host {
    platform?: string;
    settings: { define(schema: {
        voiceChannelSearchEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        voiceChannelSearchActivity?: { type: "switch"; title: string; default: boolean; onChange(): void; };
        voiceChannelSearchRecent: { type: "switch"; title: string; default: boolean; onChange(): void; };
        voiceChannelSearchOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly voiceChannelSearchEnabled: boolean; readonly voiceChannelSearchActivity?: boolean; readonly voiceChannelSearchRecent?: boolean; }; };
    ui: {
        supportsVisibleChannelDecorationContext?: boolean;
        supportsRevocablePageInput?: boolean;
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): Place;
        addChannelDecoration?: MemberVoiceCountHost["ui"]["addChannelDecoration"];
        addHeaderButton?(options: Button & { icon: string; }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    stores?: MessageLogStores;
    gateway?: Record<string, unknown>;
    hook?: MemberVoiceCountHost["hook"];
    on?(signal: unknown, handler: (event: GatewayChange) => void): void;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?: MemberVoiceCountHost["onAccountSwitch"];
    onUnload?(cleanup: () => void): void;
}

const title = "Rechercher un salon vocal";
const unavailable = "Impossible de vérifier les salons vocaux du serveur actif.";
const maxObservedRows = 256;
const maxRecentGuilds = 8;
const retention = 10 * 60_000;
const viewAndConnect = (1n << 10n) | (1n << 20n);
const maxQuery = 100;
const pageSize = 8;
const observationTime = 250;
const checkInterval = 500;
const pageLifetime = 60_000;
const hiddenChannel = 1 << 17;
const unsafeText = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

function channelDocuments(guild: "?3" | "?4") {
    return `
WITH owner AS (
    SELECT ${logCacheDocument} AS doc FROM meta WHERE k = 'me'
), local_account AS (
    SELECT JSON_EXTRACT(doc, '$.id') AS id FROM owner
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = ?1
), observed AS (
    SELECT JSON_EXTRACT(value, '$[0]') AS id, JSON_EXTRACT(value, '$[1]') AS cache_key
    FROM JSON_EACH(?2)
), documents AS (
    SELECT observed.id, ${logCacheDocument} AS doc
    FROM observed JOIN channels ON channels.k = observed.cache_key
    WHERE EXISTS (SELECT 1 FROM local_account)
), valid AS (
    SELECT id, doc, JSON_EXTRACT(doc, '$.name') AS name, JSON_EXTRACT(doc, '$.type') AS kind
    FROM documents
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            OR (JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = ${guild}))
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (2, 13)
        AND JSON_TYPE(doc, '$.name') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.name')) BETWEEN 1 AND 100
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'false') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${hiddenChannel}) = 0))
)`;
}

const channelsSql = channelDocuments("?3") + `
SELECT id AS owner, NULL AS id, NULL AS name, NULL AS kind FROM local_account
UNION ALL SELECT NULL, id, name, kind FROM valid`;

// Unlike the foreground list, a previously drawn row has no fresh visibility proof.
// Check membership and effective channel permissions both when listing it and on selection.
const recentChannelsSql = channelDocuments("?4") + `, channel AS (
    SELECT * FROM valid WHERE (?3 = '' OR id = ?3) AND COALESCE(JSON_TYPE(doc, '$.nsfw'), 'false') = 'false'
), scope AS (
    SELECT 1 FROM local_account WHERE EXISTS (SELECT 1 FROM channel)
)` + cachePermissionSources + `
SELECT channel.id, channel.name, channel.kind, guild_data.name AS guildName, ${cachedChannelPermissionFields}
${cachePermissionChannel}`;

function searchKey(value: string) {
    return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function validName(value: unknown) {
    if (typeof value === "string" && value.length <= 200 && !unsafeText.test(value)) return value.trim();
}

function parseChannel({ id, name: rawName, kind }: Row, guildId: string, ids: Set<string>): Channel | undefined {
    const name = validName(rawName);
    if (typeof id !== "string" || !ids.delete(id) || !name || (kind !== 2 && kind !== 13)) return;
    return { id, name, searchName: searchKey(name), kind, guildId };
}

async function findChannels(stores: MessageLogStores, scope: MessageLogScope, ids: Set<string>) {
    if (!ids.size) return [];
    const keys = JSON.stringify(Array.from(ids, id => [id, logCacheKey(scope.guildId, id)]));
    const [owner, ...rows] = await stores.sql<Row>(channelsSql, scope.accountId, keys, scope.guildId);
    if (owner?.owner !== scope.accountId || owner.id !== null || owner.name !== null || owner.kind !== null || rows.length > ids.size) {
        throw new Error("Unverified voice channel cache");
    }
    const channels: Channel[] = [];
    for (const row of rows) {
        const channel = parseChannel(row, scope.guildId, ids);
        if (channel) channels.push(channel);
    }
    return channels;
}

export function registerVoiceChannelSearch(host: Host, defaults: { enabled?: boolean; } = {}, formatName?: ChannelNameFormatter, now = Date.now) {
    const { ui, stores } = host;
    if (host.platform !== "windows" || ui.supportsVisibleChannelDecorationContext !== true
        || ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.currentPlace !== "function" || typeof ui.addChannelDecoration !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof ui.openUrl !== "function"
        || typeof stores?.sql !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const getPlace = ui.currentPlace.bind(ui);
    const cache = stores;
    const addDecoration = ui.addChannelDecoration.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const navigate = ui.openUrl.bind(ui);
    const sleep = host.sleep.bind(host);
    let active = true;
    let account: string | null | undefined;
    let view: View | undefined;
    let removeHeader: (() => void) | undefined;
    let removeHistory: (() => void) | undefined;
    const recent = new Map<string, Witness>();
    const roster = createMemberVoiceCount(host, () => enabled() && settings.voiceChannelSearchActivity === true, false);
    const settings = host.settings.define({
        voiceChannelSearchEnabled: { type: "switch", title: "Recherche des salons vocaux", default: defaults.enabled === true, onChange: refresh },
        voiceChannelSearchRecent: {
            type: "switch", title: "Inclure les salons vus sur mes autres serveurs ces 10 dernières minutes", default: false,
            onChange() { invalidate(); refresh(); }
        },
        ...(roster && { voiceChannelSearchActivity: {
            type: "switch" as const, title: "Afficher les effectifs et trier les salons par activité", default: true,
            onChange() { invalidate(); refresh(); }
        } }),
        voiceChannelSearchOpen: { type: "button", title, onPress: browse }
    });

    function enabled() { return active && settings.voiceChannelSearchEnabled === true; }

    function foreground(): MessageLogScope | undefined {
        if (!enabled()) return;
        try {
            const { currentUserId, guildId, channelId } = getPlace();
            if (isSnowflake(currentUserId) && isSnowflake(guildId) && isSnowflake(channelId)
                && (account === undefined || currentUserId === account)) return { accountId: currentUserId, guildId, channelId };
        } catch { }
    }

    function notice(message: string) { try { ui.toast?.(message); } catch { } }
    function close(panel: Page | undefined) { try { panel?.revoke(); } catch { } }

    function invalidate() {
        const previous = view;
        view = undefined;
        previous?.removeObservation?.();
        close(previous?.page);
        if (previous) previous.channels = [];
    }

    function trackRecent() {
        if (!enabled() || settings.voiceChannelSearchRecent !== true) {
            recent.clear();
            const stop = removeHistory;
            removeHistory = undefined;
            try { stop?.(); } catch { }
        } else if (!removeHistory) {
            try {
                let stop: (() => void) | undefined;
                stop = addDecoration({ side: "end", observeVisible: true, render({ visible, channelId, currentUserId }) {
                    if (!stop || removeHistory !== stop || visible !== true || !isSnowflake(channelId)) return null;
                    const scope = foreground();
                    if (!scope || scope.accountId !== currentUserId) return null;
                    recent.delete(channelId);
                    recent.set(channelId, { accountId: scope.accountId, guildId: scope.guildId, time: now() });
                    if (recent.size > maxObservedRows) recent.delete(recent.keys().next().value!);
                    return null;
                } });
                removeHistory = stop;
            } catch { }
        }
    }

    function witnessed(scope: MessageLogScope, guildId: string, id: string) {
        const proof = recent.get(id);
        if (!proof || proof.accountId !== scope.accountId || proof.guildId !== guildId) return false;
        const age = now() - proof.time;
        return age >= 0 && age < retention;
    }

    async function readRecent(selected: View, guildId: string, ids: Set<string>, target = "") {
        const { scope } = selected;
        const channels: Channel[] = [];
        const keys = JSON.stringify(Array.from(ids, id => [id, logCacheKey(guildId, id)]));
        const rows = await cache.sql<RecentRow>(recentChannelsSql, scope.accountId, keys, target, guildId,
            guildId.padStart(20, "0"), logCacheKey(guildId, scope.accountId));
        if (!current(selected) || rows.length > ids.size) return channels;
        for (const row of rows) {
            const channel = parseChannel(row, guildId, ids);
            const guildName = validName(row.guildName);
            if (!channel || !guildName || !witnessed(scope, guildId, channel.id)) continue;
            const access = effectiveCachedPermissions({ accountId: scope.accountId, guildId, channelId: channel.id }, row);
            if (access !== undefined && (access & viewAndConnect) === viewAndConnect) channels.push({ ...channel, guildName });
        }
        return channels;
    }

    async function appendRecent(selected: View, channels: Channel[]) {
        const byGuild = new Map<string, Set<string>>();
        const foregroundIds = new Set(channels.map(channel => channel.id));
        for (const [id, { guildId }] of [...recent].reverse()) {
            if (!witnessed(selected.scope, guildId, id)) { recent.delete(id); continue; }
            if (guildId === selected.scope.guildId || foregroundIds.has(id)) continue;
            let ids = byGuild.get(guildId);
            if (!ids && byGuild.size < maxRecentGuilds) byGuild.set(guildId, ids = new Set());
            ids?.add(id);
        }
        for (const [guildId, ids] of byGuild) {
            if (!current(selected)) return;
            try { channels.push(...await readRecent(selected, guildId, ids)); } catch { }
        }
    }

    function refresh() {
        roster?.refresh();
        trackRecent();
        if (!enabled()) {
            invalidate();
            const remove = removeHeader;
            removeHeader = undefined;
            try { remove?.(); } catch { }
        } else if (!removeHeader) {
            try { removeHeader = ui.addHeaderButton?.({ label: title, icon: "res://ic_mana_search", onPress: browse }); } catch { }
        }
    }

    function current(selected: View) {
        return view === selected && sameLogScope(selected.scope, foreground());
    }

    async function observe(selected: View, expected?: string) {
        const ids = new Set<string>();
        let listening = true;
        const remove = addDecoration({ side: "end", observeVisible: true, render({ channelId, currentUserId, visible }) {
            if (listening && view === selected && visible === true && currentUserId === selected.scope.accountId
                && isSnowflake(channelId) && (!expected || expected === channelId) && ids.size < maxObservedRows) ids.add(channelId);
            return null;
        } });
        const stop = selected.removeObservation = () => {
            if (!listening) return;
            listening = false;
            try { remove(); } catch { }
        };
        try { await sleep(observationTime); }
        finally {
            if (selected.removeObservation === stop) selected.removeObservation = undefined;
            stop();
        }
        return ids;
    }

    async function watch(selected: View) {
        try {
            for (let elapsed = 0; elapsed < pageLifetime && current(selected); elapsed += checkInterval) await sleep(checkInterval);
        } finally { if (view === selected) invalidate(); }
    }

    async function verifyAndOpen(selected: View, panel: Page, channel: Channel) {
        if (selected.page !== panel || !current(selected)) return;
        selected.page = undefined;
        close(panel);
        const { id, guildId } = channel;
        try {
            if (guildId !== selected.scope.guildId) {
                if (!witnessed(selected.scope, guildId, id)) return notice("Ce salon vocal n’est plus disponible.");
                const [latest] = await readRecent(selected, guildId, new Set([id]), id);
                if (!current(selected)) return;
                if (!latest || latest.kind !== channel.kind || latest.name !== channel.name || latest.guildName !== channel.guildName
                    || !witnessed(selected.scope, guildId, id)) return notice("Ce salon vocal n’est plus disponible.");
                return navigate(`discord://-/channels/${guildId}/${id}`);
            }
            const ids = await observe(selected, id);
            if (!current(selected)) return;
            const channels = await findChannels(cache, selected.scope, ids);
            if (!current(selected)) return;
            if (channels[0]?.id !== id) return notice("Ce salon vocal n’est plus affiché dans Discord.");
            navigate(`discord://-/channels/${selected.scope.guildId}/${id}`);
        } catch {
            if (current(selected)) notice("Impossible d’ouvrir ce salon vocal.");
        } finally { if (view === selected) invalidate(); }
    }

    function show(selected: View, offset: number) {
        if (!current(selected)) return;
        const previous = selected.page;
        selected.page = undefined;
        close(previous);
        const query = searchKey(selected.query).split(/\s+/u).filter(Boolean);
        const activity = new Map(selected.channels.map(({ id }) => [id, roster?.occupancy(selected.scope, id)]));
        // Keep pagination stable when someone moves while the user is browsing results.
        if (offset === 0) {
            selected.channels.sort((a, b) => (activity.get(b.id)?.count ?? 0) - (activity.get(a.id)?.count ?? 0)
                || a.searchName.localeCompare(b.searchName) || a.id.localeCompare(b.id));
        }
        const channels = selected.channels.map(channel => {
            const name = formatName?.(channel.name, channel.kind) ?? channel.name;
            const displayKey = name === channel.name ? channel.searchName : searchKey(name);
            return { channel, state: activity.get(channel.id), name, displayKey, server: searchKey(channel.guildName ?? "") };
        });
        const matches = channels.filter(({ channel, displayKey, server }) => query.every(term =>
            channel.searchName.includes(term) || displayKey.includes(term) || server.includes(term)));
        const names = new Map<string, number>();
        for (const { displayKey, channel: { kind } } of matches) {
            const key = kind + displayKey;
            names.set(key, (names.get(key) ?? 0) + 1);
        }
        let panel: Page | undefined;
        const canInteract = () => panel !== undefined && selected.page === panel && current(selected);
        const sections: Section[] = [
            { type: "input", label: removeHistory ? "Salon, conférence ou serveur récent" : "Nom du salon vocal ou de la conférence",
                maxLength: maxQuery, initial: selected.query, onSubmit(text) {
                if (!canInteract()) return;
                if (typeof text !== "string" || text.length > maxQuery || unsafeText.test(text)) return notice("Saisis un nom de salon sur une seule ligne.");
                selected.query = text.trim();
                show(selected, 0);
            } },
            { type: "text", text: matches.length
                ? `${matches.length} ${matches.length === 1 ? "salon visible" : "salons visibles"} · page ${offset / pageSize + 1}/${Math.ceil(matches.length / pageSize)}`
                : selected.query ? "Aucun salon affiché ne correspond à cette recherche."
                    : "Aucun salon vocal relevé dans la liste de Discord. Affiche les salons souhaités et relance la recherche." }
        ];
        for (const { channel, name, displayKey, state } of matches.slice(offset, offset + pageSize)) {
            const { id, kind, guildName } = channel;
            const location = kind === 2 ? "Vocal" : "Conférence";
            const server = guildName ? ` · ${guildName}` : "";
            const duplicate = names.get(kind + displayKey) !== 1 ? ` · ${id}` : "";
            const participants = state ? ` · ${state.count} participant${state.count > 1 ? "s" : ""}${state.joined ? " · En cours" : ""}` : "";
            sections.push({ type: "buttons", buttons: [{ label: `${name} · ${location}${server}${duplicate}${participants}`, onPress() {
                if (panel && canInteract()) void verifyAndOpen(selected, panel, channel);
            } }] });
        }
        const nav: Button[] = [];
        if (offset > 0) nav.push({ label: "Précédente", onPress() { if (canInteract()) show(selected, offset - pageSize); } });
        if (offset + pageSize < matches.length) nav.push({ label: "Suivante", onPress() { if (canInteract()) show(selected, offset + pageSize); } });
        if (nav.length) sections.push({ type: "buttons", buttons: nav });
        try {
            panel = selected.page = open({ title, sections, onClose() { if (panel && selected.page === panel && view === selected) invalidate(); } });
        } catch {
            if (current(selected)) { invalidate(); notice("Impossible d’afficher la recherche de salons vocaux."); }
        }
    }

    async function load(selected: View) {
        try {
            const ids = await observe(selected);
            if (!current(selected)) return;
            const channels = await findChannels(cache, selected.scope, ids);
            if (removeHistory && current(selected)) await appendRecent(selected, channels);
            if (!current(selected)) return;
            selected.channels = channels;
            show(selected, 0);
        } catch {
            if (current(selected)) { invalidate(); notice(unavailable); }
        }
    }

    function browse() {
        if (!active) return;
        if (!enabled()) return notice("Active la recherche vocale dans les réglages Midnightcord.");
        const scope = foreground();
        if (!scope) return notice("Ouvre un salon de serveur pour rechercher ses salons vocaux.");
        if (view && sameLogScope(view.scope, scope)) return;
        invalidate();
        const selected = view = { scope, channels: [], query: "" };
        void load(selected);
        void watch(selected).catch(() => { });
    }

    for (const name of ["channelUpdate", "channelDelete", "guildDelete", "guildUpdate", "guildRoleCreate",
        "guildRoleUpdate", "guildRoleDelete", "guildMemberUpdate", "guildMemberRemove", "ready"]) {
        const signal = host.gateway?.[name];
        if (signal == null) continue;
        try { host.on?.(signal, event => {
            const changedGuild = name === "guildDelete" || name === "guildUpdate" ? event?.id : event?.guild_id;
            if ((name === "guildMemberUpdate" || name === "guildMemberRemove")
                && isSnowflake(event?.user?.id) && event.user.id !== (view?.scope.accountId ?? foreground()?.accountId)) return;
            if (name === "ready" || !isSnowflake(changedGuild)) recent.clear();
            else {
                let affected = changedGuild === view?.scope.guildId || view?.channels.some(channel => channel.guildId === changedGuild);
                for (const [id, proof] of recent) if (proof.guildId === changedGuild) {
                    recent.delete(id);
                    affected = true;
                }
                if (!affected) return;
            }
            invalidate();
        }); } catch { }
    }
    host.onAccountSwitch(next => { account = isSnowflake(next) ? next : null; recent.clear(); invalidate(); });
    host.onUnload(() => { active = false; refresh(); });
    return {
        title: "VoiceChannelSearch", description: "Recherche les salons vocaux affichés sur ce serveur et, en option, sur les serveurs récents.",
        enabledSetting: "voiceChannelSearchEnabled" as const, buttons: [{ label: title, onPress: browse }], refresh
    };
}
