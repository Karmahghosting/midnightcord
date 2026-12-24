/*
 * Midnightcord port of CopyStatusUrls by sadan.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { registerPresenceSnapshots } from "./presence-snapshots.mts";
import { readCachedFriends, type FriendshipDateStore } from "./friendship-date.mts";

type Menu = { target: string; id: string; userId?: string; currentUserId: string | null; };
type Place = { currentUserId: string; guildId: string | null; channelId: string | null; };
type Activity = {
    name?: string; buttons?: string[]; metadata?: { button_urls?: string[]; }; timestamps?: { end?: number; };
    url?: string; details_url?: string; state_url?: string; assets?: { large_url?: string; small_url?: string; };
};
type Presence = { user?: { id?: string; }; guild_id?: string | null; status?: string; activities?: Activity[]; };
type Link = { title: string; url: string; end: number; };
type Snapshot = { account: string; guild: string | null; user: string; seen: number; links: Link[]; };
type Selection = { place: Place; snapshot: Snapshot; };
type View = { selection: Selection; page?: { revoke(): void; }; };
type Section = { type: "code"; title: string; text: string; }
    | { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };

interface Host {
    settings: { define(schema: {
        copyStatusUrlsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly copyStatusUrlsEnabled: boolean; }; };
    gateway?: { presenceUpdate?: unknown; ready?: unknown; };
    hook?(signal: unknown, handler: { after(payload: Presence, ok: boolean): void; }): void;
    discord?: { foregroundUser?(): string | null; };
    stores?: FriendshipDateStore;
    ui?: {
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): { revoke(): void; };
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: Menu): boolean; onPress(context: Menu): void;
        }): () => void;
        copy?(text: string): void;
        toast?(message: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxAge = 15 * 60_000;
const maxUsers = 128;
const maxLinks = 8;
const title = "Copier un lien d’activité";

function caption(value: unknown, fallback: string) {
    return typeof value === "string" && value.trim() && value.length <= 64 && !/[\p{C}\u2028\u2029]/u.test(value)
        ? value.trim() : fallback;
}

// QuickJS has no browser URL parser. Copy only plain HTTP(S) links, never
// an arbitrary scheme, userinfo, control characters or a second line.
function webLink(value: unknown): value is string {
    if (typeof value !== "string" || value.length > 2048 || /[^\x21-\x7e]|[\\<>"\x60]/.test(value)) return false;
    const host = /^https?:\/\/([a-z0-9.-]+)(?=[/?#]|$)/i.exec(value)?.[1];
    if (!host || host.length > 253 || !host.includes(".")) return false;
    return host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function linksFrom(event: Presence, time: number) {
    const links: Link[] = [];
    if (!["online", "idle", "dnd", "streaming"].includes(event.status ?? "") || !Array.isArray(event.activities)) return links;
    for (const activity of event.activities.slice(0, 16)) {
        if (!activity || typeof activity !== "object") continue;
        const end = activity.timestamps?.end ?? Number.MAX_SAFE_INTEGER;
        if (!Number.isSafeInteger(end) || end <= time) continue;
        const name = caption(activity.name, "Activité");
        function add(label: string, url?: string) {
            if (links.length < maxLinks && webLink(url) && !links.some(link => link.url === url))
                links.push({ title: name + " · " + label, url, end });
        }
        // Keep Discord's button index even when a sibling URL is missing.
        const urls = activity.metadata?.button_urls;
        if (Array.isArray(urls) && Array.isArray(activity.buttons)) {
            for (const [index, button] of activity.buttons.slice(0, 2).entries())
                add(caption(button, "Bouton " + (index + 1)), urls[index]);
        }
        add("Activité", activity.url);
        add("Détails", activity.details_url);
        add("Statut", activity.state_url);
        add("Grande image", activity.assets?.large_url);
        add("Petite image", activity.assets?.small_url);
        if (links.length === maxLinks) break;
    }
    return links;
}

export function registerCopyStatusUrls(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { gateway, ui, stores } = host;
    if (gateway?.presenceUpdate == null || typeof host.hook !== "function" || typeof host.discord?.foregroundUser !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function"
        || ui?.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.copy !== "function"
        || typeof ui.addMenuAction !== "function" || typeof ui.openRevocablePage !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const account = host.discord.foregroundUser.bind(host.discord);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    let active = true;
    let selectedAccount: string | null | undefined;
    let discardSnapshot: (() => void) | undefined;
    let offered: Selection | undefined;
    let view: View | undefined;
    const cache = new Map<string, Snapshot>();
    const settings = host.settings.define({
        copyStatusUrlsEnabled: { type: "switch", title: "Copier les liens d’activité", default: defaults.enabled === true, onChange: reset }
    });

    function enabled() { return active && settings.copyStatusUrlsEnabled === true; }
    function notice(message: string) { try { ui?.toast?.(message); } catch { } }
    function foreground(): Place | undefined {
        if (!enabled()) return;
        try {
            const { currentUserId, guildId = null, channelId = null } = place();
            if (isSnowflake(currentUserId) && (selectedAccount === undefined || selectedAccount === currentUserId)
                && (guildId === null || isSnowflake(guildId)) && (channelId === null || isSnowflake(channelId))
                && account() === currentUserId) return { currentUserId, guildId, channelId };
        } catch { }
    }
    function close() {
        const old = view;
        view = undefined;
        try { old?.page?.revoke(); } catch { }
    }
    function reset() { discardSnapshot?.(); cache.clear(); offered = undefined; close(); }
    function forget(user: string) {
        cache.delete(user);
        if (offered?.snapshot.user === user) offered = undefined;
        if (view?.selection.snapshot.user === user) close();
    }
    function current(selection: Selection, here = foreground()) {
        const { snapshot, place } = selection;
        const time = now();
        if (cache.get(snapshot.user) !== snapshot || time < snapshot.seen || time - snapshot.seen >= maxAge
            || !snapshot.links.some(link => link.end > time)) return false;
        return here?.currentUserId === place.currentUserId && here.guildId === place.guildId && here.channelId === place.channelId;
    }
    function select(context: Menu): Selection | undefined {
        if (!enabled() || context?.target !== "user" || !isSnowflake(context.id)
            || (context.userId !== undefined && context.userId !== context.id)) return;
        const snapshot = cache.get(context.id);
        if (!snapshot || snapshot.account !== context.currentUserId) return;
        const place = foreground();
        if (!place || place.currentUserId !== snapshot.account || (snapshot.guild && snapshot.guild !== place.guildId)) return;
        const selection = { place, snapshot };
        if (current(selection, place)) return selection;
    }

    async function show(selection: Selection) {
        close();
        const next: View = view = { selection };
        const { snapshot } = selection;
        const valid = () => view === next && current(selection);
        try {
            // Guild-less presence events belong to friends. Confirm the selected
            // account's relationship on demand before revealing any cached URL.
            if (!snapshot.guild && snapshot.user !== snapshot.account) {
                if (!stores || !(await readCachedFriends(stores, snapshot.account, [snapshot.user])).has(snapshot.user)) {
                    if (valid()) { close(); notice("Ce lien d’activité n’est pas disponible pour ce compte."); }
                    return;
                }
            }
            if (!valid()) return;
            const sections: Section[] = [];
            for (const link of snapshot.links) {
                if (link.end <= now()) continue;
                sections.push({ type: "code", title: link.title, text: link.url }, {
                    type: "buttons", buttons: [{ label: "Copier le lien", onPress() {
                        if (!valid() || link.end <= now()) return;
                        try { copy(link.url); notice("Lien d’activité copié."); }
                        catch { notice("Impossible de copier le lien."); }
                    } }]
                });
            }
            if (!sections.length) return;
            const page = open({ title, sections, onClose() { if (view === next) view = undefined; } });
            if (valid()) next.page = page;
            else page.revoke();
        } catch {
            if (valid()) { close(); notice("Impossible d’afficher les liens d’activité."); }
        }
    }

    function here() {
        const current = foreground();
        return current && { id: current.currentUserId, guild: current.guildId };
    }

    function receive(scope: { id: string; guild?: string | null; }, rows: Presence[]) {
        const seen = now();
        for (const event of rows) {
            const user = event?.user?.id;
            const guild = event?.guild_id ?? null;
            if (!isSnowflake(user) || (guild !== null && (!isSnowflake(guild) || guild !== scope.guild))
                || (!guild && user !== scope.id && typeof stores?.sql !== "function")) continue;
            const links = linksFrom(event, seen);
            if (!links.length) {
                if (cache.get(user)?.guild === guild) forget(user);
                continue;
            }
            const previous = cache.get(user);
            if (previous?.account === scope.id && previous.guild === guild && seen >= previous.seen
                && seen - previous.seen < maxAge && links.length === previous.links.length
                && links.every(({ title, url, end }, i) => previous.links[i].title === title
                    && previous.links[i].url === url && previous.links[i].end === end)) {
                previous.seen = seen;
                continue;
            }
            forget(user);
            if (cache.size >= maxUsers) {
                const oldest = cache.keys().next().value;
                if (oldest) forget(oldest);
            }
            cache.set(user, { account: scope.id, user, guild, seen, links });
        }
    }
    host.hook(gateway.presenceUpdate, {
        after(event, ok) {
            const scope = ok === true && here();
            if (scope) receive(scope, [event]);
        }
    });
    discardSnapshot = registerPresenceSnapshots<Presence>(gateway, host.hook.bind(host), here, reset, receive);
    const remove = ui.addMenuAction({
        target: "user", label: title,
        visible(context) { offered = select(context); return offered !== undefined; },
        onPress(context) {
            const previous = offered;
            offered = undefined;
            if (previous && select(context)?.snapshot === previous.snapshot && current(previous)) void show(previous);
        }
    });
    host.onAccountSwitch(id => { selectedAccount = id; reset(); });
    host.onUnload(() => { active = false; reset(); remove(); });
    return { title: "CopyStatusUrls", description: "Prévisualise et copie les liens d’activité fournis par Discord depuis le menu utilisateur." };
}
