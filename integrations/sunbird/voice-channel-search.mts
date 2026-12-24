/* SPDX-License-Identifier: GPL-3.0-or-later */

import { logCacheDocument, logCacheKey, type MessageLogScope, type MessageLogStores, sameLogScope } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import type { ChannelNameFormatter } from "./clean-channel-name.mts";
import { createMemberVoiceCount, type MemberVoiceCountHost } from "./member-count-voice.mts";

type Button = { label: string; onPress(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; maxLength: number; initial: string; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Channel = { id: string; name: string; searchName: string; kind: 2 | 13; };
type Row = { owner?: unknown; id?: unknown; name?: unknown; kind?: unknown; };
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
        voiceChannelSearchOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly voiceChannelSearchEnabled: boolean; readonly voiceChannelSearchActivity?: boolean; }; };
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
const maxQuery = 100;
const pageSize = 8;
const observationTime = 250;
const checkInterval = 500;
const pageLifetime = 60_000;
const hiddenChannel = 1 << 17;
const unsafeText = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

const channelsSql = `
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
    SELECT id, JSON_EXTRACT(doc, '$.name') AS name, JSON_EXTRACT(doc, '$.type') AS kind
    FROM documents
    WHERE JSON_TYPE(doc, '$.id') = 'text' AND JSON_EXTRACT(doc, '$.id') = id
        AND (COALESCE(JSON_TYPE(doc, '$.guild_id'), 'null') = 'null'
            OR (JSON_TYPE(doc, '$.guild_id') = 'text' AND JSON_EXTRACT(doc, '$.guild_id') = ?3))
        AND JSON_TYPE(doc, '$.type') = 'integer' AND JSON_EXTRACT(doc, '$.type') IN (2, 13)
        AND JSON_TYPE(doc, '$.name') = 'text' AND LENGTH(JSON_EXTRACT(doc, '$.name')) BETWEEN 1 AND 100
        AND COALESCE(JSON_TYPE(doc, '$.hidden'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.redacted'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'false') IN ('null', 'false')
        AND COALESCE(JSON_TYPE(doc, '$.deleted_at'), 'null') = 'null'
        AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'false') IN ('null', 'false')
        AND (JSON_TYPE(doc, '$.flags') IS NULL OR (JSON_TYPE(doc, '$.flags') = 'integer'
            AND JSON_EXTRACT(doc, '$.flags') BETWEEN 0 AND 4294967295 AND (JSON_EXTRACT(doc, '$.flags') & ${hiddenChannel}) = 0))
)
SELECT id AS owner, NULL AS id, NULL AS name, NULL AS kind FROM local_account
UNION ALL SELECT NULL, id, name, kind FROM valid`;

function searchKey(value: string) {
    return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

async function findChannels(stores: MessageLogStores, scope: MessageLogScope, ids: Set<string>) {
    if (!ids.size) return [];
    const keys = JSON.stringify(Array.from(ids, id => [id, logCacheKey(scope.guildId, id)]));
    const [owner, ...rows] = await stores.sql<Row>(channelsSql, scope.accountId, keys, scope.guildId);
    if (owner?.owner !== scope.accountId || owner.id !== null || owner.name !== null || owner.kind !== null || rows.length > ids.size) {
        throw new Error("Unverified voice channel cache");
    }
    const channels: Channel[] = [];
    const seen = new Set<string>();
    for (const { id, name: rawName, kind } of rows) {
        if (typeof id !== "string" || !ids.has(id) || seen.has(id)
            || typeof rawName !== "string" || rawName.length > 200 || unsafeText.test(rawName)
            || (kind !== 2 && kind !== 13)) continue;
        const name = rawName.trim();
        if (!name) continue;
        seen.add(id);
        channels.push({ id, name, searchName: searchKey(name), kind });
    }
    return channels;
}

export function registerVoiceChannelSearch(host: Host, defaults: { enabled?: boolean; } = {}, formatName?: ChannelNameFormatter) {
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
    const roster = createMemberVoiceCount(host, () => enabled() && settings.voiceChannelSearchActivity === true, false);
    const settings = host.settings.define({
        voiceChannelSearchEnabled: { type: "switch", title: "Recherche des salons vocaux", default: defaults.enabled === true, onChange: refresh },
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

    function refresh() {
        roster?.refresh();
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

    async function verifyAndOpen(selected: View, panel: Page, id: string) {
        if (selected.page !== panel || !current(selected)) return;
        selected.page = undefined;
        close(panel);
        try {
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
            return { ...channel, state: activity.get(channel.id), name, displayKey: name === channel.name ? channel.searchName : searchKey(name) };
        });
        const matches = channels.filter(({ searchName, displayKey }) => query.every(term => searchName.includes(term) || displayKey.includes(term)));
        const names = new Map<string, number>();
        for (const { displayKey, kind } of matches) {
            const key = kind + displayKey;
            names.set(key, (names.get(key) ?? 0) + 1);
        }
        let panel: Page | undefined;
        const canInteract = () => panel !== undefined && selected.page === panel && current(selected);
        const sections: Section[] = [
            { type: "input", label: "Nom du salon vocal ou de la conférence", maxLength: maxQuery, initial: selected.query, onSubmit(text) {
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
        for (const { id, name, displayKey, kind, state } of matches.slice(offset, offset + pageSize)) {
            const location = kind === 2 ? "Vocal" : "Conférence";
            const duplicate = names.get(kind + displayKey) !== 1 ? ` · ${id}` : "";
            const participants = state ? ` · ${state.count} participant${state.count > 1 ? "s" : ""}${state.joined ? " · En cours" : ""}` : "";
            sections.push({ type: "buttons", buttons: [{ label: `${name} · ${location}${duplicate}${participants}`, onPress() {
                if (panel && canInteract()) void verifyAndOpen(selected, panel, id);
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
            if (!view) return;
            const { accountId, guildId } = view.scope;
            const changedGuild = name === "guildDelete" || name === "guildUpdate" ? event?.id : event?.guild_id;
            if (isSnowflake(changedGuild) && changedGuild !== guildId && name !== "ready") return;
            if ((name === "guildMemberUpdate" || name === "guildMemberRemove")
                && isSnowflake(event?.user?.id) && event.user.id !== accountId) return;
            invalidate();
        }); } catch { }
    }
    host.onAccountSwitch(next => { account = isSnowflake(next) ? next : null; invalidate(); });
    host.onUnload(() => { active = false; refresh(); });
    return {
        title: "VoiceChannelSearch", description: "Recherche les salons vocaux visibles du serveur actif depuis l’en-tête ou Backpack.",
        enabledSetting: "voiceChannelSearchEnabled" as const, buttons: [{ label: title, onPress: browse }], refresh
    };
}
