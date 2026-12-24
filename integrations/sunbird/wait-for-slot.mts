/*
 * Midnightcord port of WaitForSlot by omaw and prism.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createMemberVoiceCount, type MemberVoiceCountHost } from "./member-count-voice.mts";
import { logCacheKey, logScopeArgs, type MessageLogScope, verifiedVoiceLogChannel } from "./message-log-cache-scope.mts";
import { type CachedChannelPermissions, cachePermissionChannel, cachePermissionSources, cachedChannelPermissionFields, effectiveCachedPermissions } from "./message-logger-library-cache.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type MenuContext = { id?: unknown; target?: unknown; channelId?: unknown; guildId?: unknown; currentUserId?: unknown; };
type Room = { capacity: number; name: string; };
type Request = { scope: MessageLogScope; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Button = { type: "button"; title: string; onPress(): void; };

interface Host extends MemberVoiceCountHost {
    settings: { define(schema: { waitForSlotEnabled: Switch; waitForSlotCancel: Button; waitForSlotAutoJoin?: Switch; }):
        { readonly waitForSlotEnabled: boolean; readonly waitForSlotAutoJoin?: boolean; }; };
    discord?: { voice?(action: "join", channelId: string): Promise<void>; };
    ui: MemberVoiceCountHost["ui"] & {
        addMenuAction?(options: {
            target: "channel"; label: string; visible(context: MenuContext): boolean; onPress(context: MenuContext): void;
        }): (() => void) | undefined;
        notify?(options: { title: string; body: string; durationMs?: number; onPress?(): void; }): (() => void) | undefined;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
}

const title = "Attendre une place en vocal";
const leaveTitle = "Annuler l’attente dans ce salon";
const waitTimeMs = 30 * 60_000;
const offerTimeMs = 15_000;
const checkMs = 500;
const viewAndConnect = (1n << 10n) | (1n << 20n);
const moveMembers = 1n << 24n;
const roomAccessSql = verifiedVoiceLogChannel + cachePermissionSources + `
SELECT ${cachedChannelPermissionFields},
    JSON_EXTRACT(channel.doc, '$.user_limit') AS capacity,
    CASE WHEN JSON_TYPE(channel.doc, '$.name') = 'text' AND LENGTH(JSON_EXTRACT(channel.doc, '$.name')) <= 100
        THEN JSON_EXTRACT(channel.doc, '$.name') END AS name
${cachePermissionChannel}
AND JSON_TYPE(channel.doc, '$.user_limit') = 'integer' LIMIT 1`;

export function registerWaitForSlot(host: Host, defaults: { enabled?: boolean; autoJoin?: boolean; } = {}, now = Date.now) {
    const { stores, ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function" || typeof ui.notify !== "function"
        || typeof stores?.sql !== "function" || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const currentPlace = ui.currentPlace.bind(ui);
    const addMenu = ui.addMenuAction.bind(ui);
    const notify = ui.notify.bind(ui);
    const navigate = ui.openUrl?.bind(ui);
    const voice = typeof host.discord?.voice === "function" ? host.discord.voice.bind(host.discord) : undefined;
    const sql = stores.sql.bind(stores);
    const sleep = host.sleep.bind(host);
    const roster = createMemberVoiceCount(host, enabled, false);
    if (!roster) return;
    let active = true;
    let request: Request | undefined;
    let offer: Request | undefined;
    let dismiss: (() => void) | undefined;
    let menu: (() => void) | undefined;
    let leaveMenu: (() => void) | undefined;
    let account: string | null | undefined;

    const settings = host.settings.define({
        waitForSlotEnabled: { type: "switch", title, default: defaults.enabled === true, onChange: refresh },
        waitForSlotCancel: { type: "button", title: "Annuler l’attente d’une place", onPress: cancelFromSettings },
        ...(voice && { waitForSlotAutoJoin: { type: "switch" as const, title: "Rejoindre dès qu’une place se libère",
            default: defaults.autoJoin === true, onChange() { } } })
    });

    function enabled() { return active && settings.waitForSlotEnabled === true; }
    function toast(text: string) { try { ui.toast?.(text); } catch { } }

    function foreground() {
        try {
            const { currentUserId, guildId } = currentPlace();
            if (isSnowflake(currentUserId) && isSnowflake(guildId) && (account === undefined || account === currentUserId)) {
                return { accountId: currentUserId, guildId };
            }
        } catch { }
    }

    function selection(ctx: MenuContext): MessageLogScope | undefined {
        if (!enabled() || ctx.target !== "channel" || !isSnowflake(ctx.id)
            || (ctx.channelId != null && ctx.channelId !== ctx.id)) return;
        const scope = foreground();
        // Desktop supplies the clicked channel ID and account. A native visible-row witness
        // under the same foreground guild still has to match this exact ID before use.
        if (scope && scope.accountId === ctx.currentUserId && (ctx.guildId == null || scope.guildId === ctx.guildId)) {
            return { ...scope, channelId: ctx.id };
        }
    }

    function inScope(expected: Request) {
        const scope = foreground();
        return enabled() && expected.scope.accountId === scope?.accountId && expected.scope.guildId === scope.guildId;
    }

    function current(expected: Request) { return request === expected && inScope(expected); }
    function removeLeaveMenu() {
        const remove = leaveMenu;
        leaveMenu = undefined;
        try { remove?.(); } catch { }
    }

    function cancel() {
        request = offer = undefined;
        removeLeaveMenu();
        const close = dismiss;
        dismiss = undefined;
        try { close?.(); } catch { }
    }
    function cancelFromSettings() {
        if (!enabled() || (!request && !offer)) return;
        cancel();
        toast("Attente annulée.");
    }

    function showLeaveMenu(expected: Request) {
        // Bind the action to this particular wait, even if a new queue later uses the same room.
        const matches = (ctx: MenuContext) => current(expected) && selection(ctx)?.channelId === expected.scope.channelId;
        try {
            leaveMenu = addMenu({ target: "channel", label: leaveTitle, visible: matches, onPress(ctx) {
                if (matches(ctx)) cancelFromSettings();
            } });
        } catch { /* The settings action remains available. */ }
    }

    async function readRoom(scope: MessageLogScope): Promise<Room | undefined> {
        const args = logScopeArgs(scope);
        if (!args) return;
        try {
            const rows = await sql<CachedChannelPermissions & { capacity: number; name: unknown; }>(roomAccessSql, ...args,
                scope.guildId.padStart(20, "0"), logCacheKey(scope.guildId, scope.accountId));
            if (rows.length !== 1) return;
            const [room] = rows;
            const permissions = effectiveCachedPermissions(scope, room);
            if (permissions === undefined || (permissions & viewAndConnect) !== viewAndConnect || (permissions & moveMembers) !== 0n
                || !Number.isSafeInteger(room.capacity) || room.capacity < 1 || room.capacity > 99) return;
            return { capacity: room.capacity, name: safeProfileName(room.name) || "Le salon vocal" };
        } catch { }
    }

    async function enter(scope: MessageLogScope, room: Room) {
        const url = `discord://-/channels/${scope.guildId}/${scope.channelId}`;
        if (voice) {
            try {
                await voice("join", scope.channelId);
                toast(`Connexion à ${room.name}.`);
                return;
            } catch {
                if (!navigate) return toast("Impossible de rejoindre ce salon vocal.");
            }
        }
        navigate?.(url);
    }

    async function announce(expected: Request, room: Room) {
        const title = "Une place est libre en vocal";
        if (voice && settings.waitForSlotAutoJoin === true) {
            offer = expected;
            try {
                await voice("join", expected.scope.channelId);
                if (offer === expected) toast(`Place libre : connexion à ${room.name}.`);
                return;
            } catch {
                if (offer !== expected || !inScope(expected)) return;
            } finally { if (offer === expected) cancel(); }
        }
        if (!navigate && !voice) {
            notify({ title, body: `Tu peux rejoindre ${room.name} depuis la liste des salons.` });
            return;
        }
        offer = expected;
        const began = now();
        const available = () => offer === expected && inScope(expected) && now() >= began && now() - began < offerTimeMs;
        let claimed = false;
        dismiss = notify({ title, body: voice ? `Rejoindre ${room.name}.` : `Ouvrir ${room.name} dans Discord.`, durationMs: offerTimeMs, onPress() {
            if (claimed || !available()) return;
            claimed = true;
            const { scope } = expected;
            void readRoom(scope).then(latest => {
                if (!available()) return;
                const state = roster?.occupancy(scope, scope.channelId);
                if (!latest || latest.capacity !== room.capacity || !state || state.joined || state.count >= latest.capacity) {
                    return toast("Cette place n’est plus disponible.");
                }
                return enter(scope, latest);
            }).catch(() => {
                if (available()) toast("Impossible d’ouvrir ce salon vocal.");
            }).finally(() => { if (offer === expected) cancel(); });
        } });
        void expireOffer(expected, available).catch(() => { });
    }

    async function expireOffer(expected: Request, available: () => boolean) {
        try {
            for (let elapsed = 0; elapsed < offerTimeMs && available(); elapsed += checkMs) await sleep(checkMs);
        } finally {
            if (offer === expected) cancel();
        }
    }

    async function wait(expected: Request) {
        const { scope } = expected;
        const room = await readRoom(scope);
        if (!current(expected)) return;
        const start = roster?.occupancy(scope, scope.channelId);
        if (!room || !start || start.joined || start.count < room.capacity) {
            toast("L’attente est disponible pour un salon vocal complet que tu peux rejoindre.");
            return;
        }
        showLeaveMenu(expected);
        toast(`Place en attente dans ${room.name}.`);
        const began = now();
        while (current(expected)) {
            await sleep(checkMs);
            if (!current(expected) || now() < began || now() - began >= waitTimeMs) return;
            const state = roster?.occupancy(scope, scope.channelId);
            if (!state || state.joined) return;
            if (state.count >= room.capacity) continue;
            const latestRoom = await readRoom(scope);
            if (!current(expected) || !latestRoom || latestRoom.capacity !== room.capacity) return;
            const latest = roster?.occupancy(scope, scope.channelId);
            if (!latest || latest.joined) return;
            if (latest.count >= room.capacity) continue;
            await announce(expected, latestRoom);
            return;
        }
    }

    function press(ctx: MenuContext) {
        const scope = selection(ctx);
        if (!scope || !roster?.occupancy(scope, scope.channelId)) return;
        if (request?.scope.channelId === scope.channelId && current(request)) return;
        cancel();
        const expected = request = { scope };
        void wait(expected).catch(() => {
            if (current(expected)) toast("Impossible de surveiller ce salon vocal.");
            if (offer === expected) cancel();
        }).finally(() => {
            if (request !== expected) return;
            request = undefined;
            removeLeaveMenu();
        });
    }

    function refresh() {
        roster?.refresh();
        if (!enabled()) {
            cancel();
            const previous = menu;
            menu = undefined;
            try { previous?.(); } catch { }
        } else if (!menu) {
            try {
                menu = addMenu({ target: "channel", label: title, visible(ctx) {
                    const scope = selection(ctx);
                    const state = scope && roster?.occupancy(scope, scope.channelId);
                    return Boolean(state && !state.joined && state.count > 0 && !(leaveMenu && request?.scope.channelId === scope?.channelId));
                }, onPress: press });
            } catch { }
        }
    }

    host.onAccountSwitch(value => { account = isSnowflake(value) ? value : null; cancel(); });
    host.onUnload(() => { active = false; refresh(); });
    refresh();
    return { title: "WaitForSlot", description: voice
        ? "Prévient ou connecte quand une place se libère dans un salon vocal complet que tu as choisi."
        : "Prévient quand une place se libère dans un salon vocal complet que tu as choisi.", refresh };
}
