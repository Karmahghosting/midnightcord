/*
 * Midnightcord's server-tooltip MemberCount for the Sunbird plugin API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { logCacheDocument, logScopeArgs } from "./message-log-cache-scope.mts";
import { verifiedReplyChannel } from "./quick-reply-cache.mts";
import { createMemberVoiceCount, type MemberVoiceCountHost } from "./member-count-voice.mts";

type Tooltip = (() => void) & {
    update?(guildId?: string): void;
    isLatest?(guildId: string): boolean;
};
type Header = { remove?: () => void; };
type Page = { revoke(): void; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; } | { type: "buttons"; buttons: Button[]; };
type Snapshot = { accountId: string; guildId: string; channelId: string; page?: Page; };
type Response = { status: number; ok: boolean; text(): string; };

interface Host extends MemberVoiceCountHost {
    settings: {
        define(schema: {
            memberCountEnabled?: { type: "switch"; title: string; default: boolean; onChange(): void; };
            memberCountToolTip: { type: "switch"; title: string; default: boolean; onChange(): void; };
            memberCountVoiceActivity?: { type: "switch"; title: string; default: boolean; onChange(): void; };
            memberCountCurrentChannel?: { type: "switch"; title: string; default: boolean; onChange(): void; };
            memberCountMemberList?: { type: "switch"; title: string; default: boolean; onChange(): void; };
            memberCountOpen?: { type: "button"; title: string; onPress(): void; };
        }): { readonly memberCountEnabled?: boolean; readonly memberCountToolTip: boolean; readonly memberCountVoiceActivity?: boolean;
            readonly memberCountCurrentChannel?: boolean; readonly memberCountMemberList?: boolean; };
    };
    ui: Omit<MemberVoiceCountHost["ui"], "currentPlace"> & {
        addServerTooltip?(options: { render(context: { guildId: string; }): string | undefined; }): Tooltip;
        addHeaderButton?(options: Button & { icon: string; }): () => void;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(message: string): void;
        currentPlace?(): { currentUserId: string | null; guildId?: string | null; channelId?: string | null; };
    };
    discord?: {
        get?(path: string): Promise<Response>;
        foregroundUser?(): string | null;
        getForForeground?(account: string, path: string): Promise<Response>;
        canReadForForeground?(path: string): boolean;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

type Hover = { guildId: string; accountId: string; generation: number; };
type CacheEntry = { label?: string; expiresAt: number; };

const hoverDelay = 400;
const cacheTtl = 5 * 60_000;
const rateLimitCooldown = 60_000;
const maxCacheEntries = 128;
const maxResponseLength = 1_048_576;
const panelTitle = "Effectifs du serveur actif";
const unavailable = "Impossible de vérifier les effectifs du serveur.";
const currentMembers = verifiedReplyChannel + `, server AS (
    SELECT ${logCacheDocument} AS doc FROM guilds WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
)
SELECT JSON_EXTRACT(doc, '$.member_count') AS total FROM server
WHERE COALESCE(JSON_EXTRACT(doc, '$.id'), JSON_EXTRACT(doc, '$.properties.id')) = ?4
 AND COALESCE(JSON_EXTRACT(doc, '$.properties.id'), ?4) = ?4
 AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null','false')
 AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null','false')
 AND JSON_TYPE(doc, '$.member_count') = 'integer';`;

const threadMembers = verifiedReplyChannel + `
SELECT JSON_EXTRACT(channel.doc, '$.member_count') AS total FROM channel
WHERE EXISTS (SELECT 1 FROM scope) AND JSON_EXTRACT(channel.doc, '$.type') IN (10, 11, 12)
 AND JSON_TYPE(channel.doc, '$.member_count') = 'integer';`;
const threadCountLimit = 50;

function isCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function formatCount(count: number) {
    return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f");
}

function threadLabel(count: number) {
    if (count >= threadCountLimit) return threadCountLimit + " membres ou plus dans le fil";
    return count + (count === 1 ? " membre dans le fil" : " membres dans le fil");
}

function readCounts(text: unknown, guildId: string) {
    if (typeof text !== "string" || text.length > maxResponseLength) return;
    const value = JSON.parse(text) as { id?: unknown; approximate_member_count?: unknown; approximate_presence_count?: unknown; } | null;
    const members = value?.approximate_member_count;
    if (value?.id !== guildId || !isCount(members)) return;
    const online = value.approximate_presence_count;
    const total = `≈ ${formatCount(members)} ${members === 1 ? "membre" : "membres"}`;
    return isCount(online) && online <= members ? `${total} · ≈ ${formatCount(online)} en ligne` : total;
}

function sameHover(left: Hover | undefined, right: Hover) {
    return left?.generation === right.generation && left.guildId === right.guildId && left.accountId === right.accountId;
}

export function registerMemberCount(
    host: Host, defaults: { enabled?: boolean; toolTip?: boolean; voiceActivity?: boolean; memberList?: boolean; } = {}, now = Date.now, includePluginSwitch = false
) {
    const { ui, discord } = host;
    if (typeof ui.addServerTooltip !== "function" || typeof ui.currentPlace !== "function"
        || (typeof discord?.get !== "function" && typeof discord?.getForForeground !== "function")
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const addTooltip = ui.addServerTooltip.bind(ui);
    const currentPlace = ui.currentPlace.bind(ui);
    const get = discord.get?.bind(discord);
    const scopedRead = discord.getForForeground?.bind(discord);
    const open = scopedRead && ui.supportsRevocablePageOnClose === true ? ui.openRevocablePage?.bind(ui) : undefined;
    const addHeader = open && ui.addHeaderButton?.bind(ui);
    const sleep = host.sleep.bind(host);

    const cache = new Map<string, CacheEntry>();
    let active = true;
    let generation = 0;
    let tooltip: Tooltip | undefined;
    const addRow = ui.supportsVisibleChannelDecorationContext && typeof host.stores?.sql === "function"
        ? ui.addChannelDecoration?.bind(ui) : undefined;
    let row: (() => void) & { update?(channel?: string): void; } | undefined;
    let display: { channel: string; guild: string; owner: string; text?: string; } | undefined;
    let revision = 0;
    let expectedAccount: string | null | undefined;
    let cacheAccount: string | null = null;
    let queued: Hover | undefined;
    let requesting: Hover | undefined;
    let draining = false;
    let redrawing = false;
    let expiryPending = false;
    let rateLimitedUntil = 0;
    let header: Header | undefined;
    let snapshot: Snapshot | undefined;

    function clearCache() {
        generation++;
        queued = undefined;
        cache.clear();
        rateLimitedUntil = 0;
    }

    function foregroundAccount() {
        let account: unknown;
        try {
            account = currentPlace()?.currentUserId;
            if (discord?.foregroundUser && discord.foregroundUser() !== account) return null;
        } catch { return null; }
        return isSnowflake(account) && (expectedAccount === undefined || account === expectedAccount) ? account : null;
    }

    function latest(guildId: string) {
        try { return tooltip?.isLatest?.(guildId) === true; } catch { return false; }
    }

    function currentAccount(hover: Hover) {
        return active && tooltip !== undefined && generation === hover.generation && foregroundAccount() === hover.accountId;
    }

    function current(hover: Hover) {
        return currentAccount(hover) && latest(hover.guildId);
    }

    function redraw(guildId?: string) {
        redrawing = true;
        try { tooltip?.update?.(guildId); } catch { }
        finally { redrawing = false; }
    }

    function scheduleExpiry() {
        const oldest = cache.values().next().value;
        if (expiryPending || !tooltip || !oldest) return;
        const delay = Math.min(cacheTtl, Math.max(0, oldest.expiresAt - now()));
        expiryPending = true;
        void Promise.resolve().then(() => sleep(delay)).then(() => {
            expiryPending = false;
            if (!tooltip) return;
            const time = now();
            for (const [guildId, entry] of cache) {
                if (entry.expiresAt > time) continue;
                cache.delete(guildId);
                // Sunbird evaluates update(guildId) synchronously. Remove the old row without treating the redraw as a hover.
                redraw(guildId);
            }
            scheduleExpiry();
        }, () => { expiryPending = false; });
    }

    function remember(hover: Hover, label?: string) {
        cache.delete(hover.guildId);
        if (cache.size >= maxCacheEntries) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) {
                cache.delete(oldest);
                redraw(oldest);
            }
        }
        cache.set(hover.guildId, { label, expiresAt: now() + cacheTtl });
        scheduleExpiry();
        redraw(hover.guildId);
    }

    async function read(hover: Hover) {
        requesting = hover;
        let label: string | undefined;
        try {
            const path = `/guilds/${hover.guildId}?with_counts=true`;
            if (discord?.canReadForForeground && !discord.canReadForForeground(path)) return;
            const response = await (scopedRead ? scopedRead(hover.accountId, path) : get?.(path));
            if (!response || !currentAccount(hover)) return;
            if (response.status === 429) {
                rateLimitedUntil = now() + rateLimitCooldown;
                return;
            }
            if (!latest(hover.guildId)) return;
            if (response.status === 200 && response.ok) label = readCounts(response.text(), hover.guildId);
        } catch { }
        finally { requesting = undefined; }
        if (current(hover)) remember(hover, label);
    }

    async function drain() {
        draining = true;
        try {
            while (queued) {
                const hover = queued;
                await sleep(hoverDelay);
                if (queued !== hover) continue;
                queued = undefined;
                if (current(hover) && now() >= rateLimitedUntil) await read(hover);
            }
        } catch { queued = undefined; }
        finally { draining = false; }
    }

    function render({ guildId }: { guildId: string; }) {
        if (!active || !tooltip || !enabled() || !isSnowflake(guildId)) return;
        const accountId = foregroundAccount();
        if (cacheAccount !== accountId) {
            clearCache();
            cacheAccount = accountId;
        }
        if (!accountId) return;

        const found = cache.get(guildId);
        if (found && found.expiresAt > now()) return found.label;
        if (redrawing || now() < rateLimitedUntil) return;
        const hover = { guildId, accountId, generation };
        if (sameHover(queued, hover) || sameHover(requesting, hover)) return;
        queued = hover;
        if (!draining) void drain();
    }

    function unmount() {
        const previous = tooltip;
        tooltip = undefined;
        try { previous?.(); } catch { }
    }

    function inView(state: NonNullable<typeof display>) {
        const place = currentPlace();
        return display === state && foregroundAccount() === state.owner
            && place.guildId === state.guild && place.channelId === state.channel;
    }

    async function readThread(accountId: string, guildId: string, channelId: string) {
        const args = logScopeArgs({ accountId, guildId, channelId });
        if (!args) return;
        const rows = await host.stores?.sql<{ total: unknown }>(threadMembers, ...args);
        return rows?.length === 1 && isCount(rows[0].total) && rows[0].total > 0 ? threadLabel(rows[0].total) : undefined;
    }

    async function readTotal(state: NonNullable<typeof display>) {
        const args = logScopeArgs({ accountId: state.owner, guildId: state.guild, channelId: state.channel });
        if (!args || !inView(state)) return;
        const thread = await readThread(state.owner, state.guild, state.channel);
        if (!inView(state)) return;
        if (thread) {
            state.text = thread;
            row?.update?.(state.channel);
            return;
        }
        const result = await host.stores?.sql<{ total: unknown }>(currentMembers, ...args, state.guild.padStart(20, "0"));
        if (!inView(state) || result?.length !== 1 || !isCount(result[0].total) || result[0].total < 1) return;
        const total = result[0].total;
        state.text = formatCount(total) + (total === 1 ? " membre" : " membres");
        row?.update?.(state.channel);
    }

    // The visible channel list is the only desktop list with a scoped row callback.
    function syncRow() {
        row?.();
        row = undefined;
        display = undefined;
        const version = ++revision;
        if (!active || !addRow || settings.memberCountEnabled === false || !settings.memberCountCurrentChannel) return;
        row = addRow({ side: "end", observeVisible: true, render(ctx) {
            if (version !== revision || !ctx.visible || !isSnowflake(ctx.channelId)) return null;
            const owner = foregroundAccount();
            const { guildId: guild, channelId: channel } = currentPlace();
            if (!owner || (ctx.currentUserId != null && ctx.currentUserId !== owner) || !isSnowflake(guild) || channel !== ctx.channelId) return null;
            if (!display || !inView(display)) {
                display = { owner, guild, channel };
                void readTotal(display).catch(() => undefined);
            }
            return display.text ?? null;
        } });
        void (async () => {
            let last = now();
            let previous = currentPlace().channelId;
            while (version === revision && row) {
                await sleep(1000);
                if (version !== revision || !row) break;
                const next = currentPlace().channelId;
                if (next !== previous || (display && (!inView(display) || now() - last >= 60_000))) {
                    previous = next;
                    last = now();
                    display = undefined;
                    row.update?.();
                }
            }
        })().catch(() => undefined);
    }

    function closeSnapshot() {
        const previous = snapshot;
        snapshot = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function selected(): Snapshot | undefined {
        if (!active || settings.memberCountEnabled === false) return;
        try {
            const { guildId, channelId, currentUserId } = currentPlace();
            if (isSnowflake(currentUserId) && isSnowflake(guildId) && isSnowflake(channelId)
                && currentUserId === foregroundAccount()) return { accountId: currentUserId, guildId, channelId };
        } catch { }
    }

    function viewing(item: Snapshot) {
        if (snapshot !== item) return false;
        const place = selected();
        if (place?.accountId === item.accountId && place.guildId === item.guildId && place.channelId === item.channelId) return true;
        closeSnapshot();
        return false;
    }

    function present(item: Snapshot, sections: Section[]) {
        if (!open || !viewing(item)) return;
        const next: Snapshot = { accountId: item.accountId, guildId: item.guildId, channelId: item.channelId };
        snapshot = next;
        try { item.page?.revoke(); } catch { }
        if (!viewing(next)) return;
        try {
            const page = open({ title: panelTitle, sections, onClose() { if (snapshot === next) closeSnapshot(); } });
            if (viewing(next)) {
                next.page = page;
                return next;
            }
            page.revoke();
        } catch { if (snapshot === next) closeSnapshot(); }
    }

    async function inspect(item: Snapshot) {
        if (!scopedRead || !viewing(item)) return;
        const loading = present(item, [{ type: "text", text: "Lecture des effectifs…" }]);
        if (!loading) return;
        let label: string | undefined;
        try {
            const path = `/guilds/${item.guildId}?with_counts=true`;
            if (now() >= rateLimitedUntil && (!discord?.canReadForForeground || discord.canReadForForeground(path))) {
                const response = await scopedRead(item.accountId, path);
                if (!viewing(loading)) return;
                if (response.status === 429) rateLimitedUntil = now() + rateLimitCooldown;
                else if (response.status === 200 && response.ok) label = readCounts(response.text(), item.guildId);
            }
        } catch { }
        if (!viewing(loading)) return;
        let thread: string | undefined;
        try { thread = await readThread(item.accountId, item.guildId, item.channelId); } catch { }
        if (!viewing(loading)) return;
        const sections: Section[] = [{ type: "text", text: label ?? (now() < rateLimitedUntil
            ? "Discord limite la lecture des effectifs. Réessaie dans un moment." : unavailable) }];
        if (thread) sections.push({ type: "text", text: thread });
        if (voiceCount && settings.memberCountVoiceActivity) {
            const visible = voiceCount.visibleTotal(loading);
            sections.push({ type: "text", text: visible
                ? formatCount(visible.count) + " en vocal dans " + (visible.rooms === 1 ? "1 salon visible" : visible.rooms + " salons visibles")
                : "Le nombre de participants en vocal n’est pas encore vérifié." });
        }
        let result: Snapshot | undefined;
        sections.push({ type: "buttons", buttons: [{ label: "Actualiser", onPress() {
            if (result && viewing(result)) void inspect(result);
        } }] });
        result = present(loading, sections);
    }

    function browse() {
        if (!open || !active || settings.memberCountEnabled === false || (snapshot && viewing(snapshot))) return;
        const item = selected();
        if (!item) {
            try { ui.toast?.("Ouvre un salon de serveur pour voir les effectifs."); } catch { }
            return;
        }
        snapshot = item;
        void inspect(item);
    }

    function syncHeader() {
        closeSnapshot();
        const previous = header;
        header = undefined;
        try { previous?.remove?.(); } catch { }
        if (!active || !addHeader || settings.memberCountEnabled === false || !settings.memberCountMemberList) return;
        const next: Header = header = {};
        try {
            next.remove = addHeader({ icon: "res://ic_mana_users", label: panelTitle, onPress() { if (header === next) browse(); } });
        } catch { header = undefined; }
    }

    function refresh() {
        if (!active) return;
        syncHeader();
        syncRow();
        voiceCount?.refresh();
        if (!enabled()) {
            clearCache();
            unmount();
        } else if (!tooltip) {
            try {
                const registration = addTooltip({ render });
                if (typeof registration.isLatest === "function" && typeof registration.update === "function") tooltip = registration;
                else registration();
            } catch { }
        }
    }

    function enabled() {
        return settings.memberCountEnabled !== false && settings.memberCountToolTip;
    }

    const voiceCount = createMemberVoiceCount(host, () => settings.memberCountEnabled !== false && settings.memberCountVoiceActivity === true);
    const settings = host.settings.define({
        ...(addRow && { memberCountCurrentChannel: {
            type: "switch" as const, title: "Effectif du serveur à côté du salon actif", default: false, onChange: refresh
        } }),
        ...(includePluginSwitch && { memberCountEnabled: {
            type: "switch" as const, title: "Activer MemberCount", default: defaults.enabled === true, onChange: refresh
        } }),
        ...(addHeader && { memberCountMemberList: {
            type: "switch" as const, title: "Bouton d’effectifs près de la liste des membres",
            default: (includePluginSwitch || defaults.enabled !== false) && defaults.memberList !== false, onChange: syncHeader
        } }),
        ...(open && { memberCountOpen: { type: "button" as const, title: panelTitle, onPress: browse } }),
        memberCountToolTip: {
            type: "switch",
            title: "Membres et présence dans l’infobulle serveur",
            default: (includePluginSwitch || defaults.enabled !== false) && defaults.toolTip !== false,
            onChange: refresh
        },
        ...(voiceCount && { memberCountVoiceActivity: {
            type: "switch" as const, title: "Participants dans les salons vocaux visibles",
            default: (includePluginSwitch || defaults.enabled !== false) && defaults.voiceActivity !== false,
            onChange: refresh
        } })
    });
    host.onAccountSwitch(accountId => {
        expectedAccount = isSnowflake(accountId) ? accountId : null;
        cacheAccount = null;
        syncHeader();
        syncRow();
        clearCache();
        redraw();
    });
    host.onUnload(() => {
        active = false;
        syncHeader();
        syncRow();
        clearCache();
        unmount();
    });
    refresh();
    return {
        title: "MemberCount",
        ...(open && { buttons: [{ label: panelTitle, onPress: browse }] }),
        description: voiceCount ? "Affiche les effectifs du serveur dans son infobulle et les participants dans les salons vocaux visibles."
            : "Affiche les nombres approximatifs de membres et de personnes en ligne dans une infobulle serveur.",
        refresh
    };
}
