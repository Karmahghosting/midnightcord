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

interface Host extends MemberVoiceCountHost {
    settings: {
        define(schema: {
            memberCountEnabled?: { type: "switch"; title: string; default: boolean; onChange(): void; };
            memberCountToolTip: { type: "switch"; title: string; default: boolean; onChange(): void; };
            memberCountVoiceActivity?: { type: "switch"; title: string; default: boolean; onChange(): void; };
            memberCountCurrentChannel?: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly memberCountEnabled?: boolean; readonly memberCountToolTip: boolean; readonly memberCountVoiceActivity?: boolean; readonly memberCountCurrentChannel?: boolean; };
    };
    ui: Omit<MemberVoiceCountHost["ui"], "currentPlace"> & {
        addServerTooltip?(options: { render(context: { guildId: string; }): string | undefined; }): Tooltip;
        currentPlace?(): { currentUserId: string | null; guildId?: string | null; channelId?: string | null; };
    };
    discord?: {
        get?(path: string): Promise<{ status: number; ok: boolean; text(): string; }>;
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
const currentMembers = verifiedReplyChannel + `, server AS (
    SELECT ${logCacheDocument} AS doc FROM guilds WHERE k = ?5 AND EXISTS (SELECT 1 FROM scope)
)
SELECT JSON_EXTRACT(doc, '$.member_count') AS total FROM server
WHERE COALESCE(JSON_EXTRACT(doc, '$.id'), JSON_EXTRACT(doc, '$.properties.id')) = ?4
 AND COALESCE(JSON_EXTRACT(doc, '$.properties.id'), ?4) = ?4
 AND COALESCE(JSON_TYPE(doc, '$.unavailable'), 'null') IN ('null','false')
 AND COALESCE(JSON_TYPE(doc, '$.deleted'), 'null') IN ('null','false')
 AND JSON_TYPE(doc, '$.member_count') = 'integer';`;

function isCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function formatCount(count: number) {
    return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f");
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
    host: Host, defaults: { enabled?: boolean; toolTip?: boolean; voiceActivity?: boolean; } = {}, now = Date.now, includePluginSwitch = false
) {
    const { ui, discord } = host;
    if (typeof ui.addServerTooltip !== "function" || typeof ui.currentPlace !== "function" || typeof discord?.get !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const addTooltip = ui.addServerTooltip.bind(ui);
    const currentPlace = ui.currentPlace.bind(ui);
    const get = discord.get.bind(discord);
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

    function clearCache() {
        generation++;
        queued = undefined;
        cache.clear();
        rateLimitedUntil = 0;
    }

    function foregroundAccount() {
        let account: unknown;
        try { account = currentPlace()?.currentUserId; } catch { }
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
            const response = await get(`/guilds/${hover.guildId}?with_counts=true`);
            if (!currentAccount(hover)) return;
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

    async function readTotal(state: NonNullable<typeof display>) {
        const args = logScopeArgs({ accountId: state.owner, guildId: state.guild, channelId: state.channel });
        if (!args || !inView(state)) return;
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

    function refresh() {
        if (!active) return;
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
        syncRow();
        clearCache();
        redraw();
    });
    host.onUnload(() => {
        active = false;
        syncRow();
        clearCache();
        unmount();
    });
    refresh();
    return {
        title: "MemberCount",
        description: voiceCount ? "Affiche les effectifs du serveur dans son infobulle et les participants dans les salons vocaux visibles."
            : "Affiche les nombres approximatifs de membres et de personnes en ligne dans une infobulle serveur.",
        refresh
    };
}
