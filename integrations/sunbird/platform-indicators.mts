/*
 * Midnightcord port of PlatformIndicators.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Location = "list" | "messages" | "profiles";
type Preferences = Partial<Record<Location | "enabled" | "showBots" | "colorMobileIndicator", boolean>>;
type Decoration = { (): void; update?(userId?: string): void; };
type Badge = { text: string; icons: { svg: string; color: number; }[]; };
type User = { userId: string; currentUserId?: string | null; };
type AddDecoration = (options: { render(context: User): Badge | null; }) => Decoration;
type Presence = {
    user?: { id?: string; bot?: boolean; };
    status?: string;
    guild_id?: string | null;
    client_status?: Record<string, unknown>;
};

interface Host {
    gateway?: { presenceUpdate?: unknown; ready?: unknown; };
    hook?(signal: unknown, handler: { after(payload: Presence, ok: boolean): void; }): void;
    onAccountSwitch?(callback: (id: string | null) => void): void;
    onUnload?(callback: () => void): void;
    discord?: { foregroundUser?(): string | null; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; };
        addMemberDecoration?: AddDecoration;
        addMessageHeaderDecoration?: AddDecoration;
        addProfileSection?(options: { title: string; render(context: User): string | null; }): Decoration;
    };
    settings: { define(schema: Record<string, Switch>): Readonly<Record<string, boolean>>; };
}

const platforms = [
    ["desktop", "Ordinateur", "M2 3h20v14H13v2h5v2H6v-2h5v-2H2zM4 5v10h16V5z"],
    ["mobile", "Mobile", "M6 1h12v22H6zM8 3v15h8V3zM11 19v2h2v-2z"],
    ["web", "Web", "M2 3h20v18H2zM4 9v10h16V9zM5 5v2h2V5zM9 5v2h2V5z"],
    ["embedded", "Console", "M5 5h14l4 14h-5l-3-3H9l-3 3H1zM6 8v2H4v2h2v2h2v-2h2v-2H8V8zM15 10v2h2v-2zM18 8v2h2V8z"]
].map(([key, label, path]) => ({ key, label, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill-rule="evenodd" d="' + path + '"/></svg>' }));

const colors = { online: 0xff23a55a, idle: 0xfff0b232, dnd: 0xfff23f43 };
function available(value: unknown): value is keyof typeof colors {
    return value === "online" || value === "idle" || value === "dnd";
}

export function registerPlatformIndicators(host: Host, defaults: Preferences = {}) {
    const { ui, gateway } = host;
    if (gateway?.presenceUpdate == null || typeof host.hook !== "function" || typeof ui.currentPlace !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const surfaces: { key: string; add: AddDecoration; handle?: Decoration; }[] = [];
    const schema: Record<string, Switch> = {};
    function toggle(title: string, value: boolean): Switch {
        return { type: "switch", title, default: value, onChange: refresh };
    }
    function addSurface(key: string, label: string, value: boolean, add: AddDecoration) {
        schema[key] = toggle(label, value);
        surfaces.push({ key, add });
    }
    if (typeof ui.addMemberDecoration === "function") addSurface("platformIndicatorsList", "Plateformes dans la liste des membres et des DM",
        defaults.list !== false, ui.addMemberDecoration.bind(ui));
    if (typeof ui.addMessageHeaderDecoration === "function") addSurface("platformIndicatorsMessages", "Plateformes à côté des auteurs",
        defaults.messages !== false, ui.addMessageHeaderDecoration.bind(ui));
    if (typeof ui.addProfileSection === "function") {
        const profile = ui.addProfileSection.bind(ui);
        addSurface("platformIndicatorsProfiles", "Plateformes sur les profils", defaults.profiles !== false,
            ({ render }) => profile({ title: "Plateformes", render: context => render(context)?.text ?? null }));
    }
    if (!surfaces.length) return;
    const settings = host.settings.define({
        platformIndicatorsEnabled: toggle("Afficher les plateformes de connexion", defaults.enabled === true),
        ...schema,
        platformIndicatorsBots: toggle("Afficher les plateformes des bots", defaults.showBots === true),
        platformIndicatorsMobileColor: toggle("Colorer le mobile selon le statut", defaults.colorMobileIndicator !== false)
    });

    // A snapshot, never a presence history. No disk, requests or polling.
    type Device = { platform: typeof platforms[number]; state: keyof typeof colors; };
    const cache = new Map<string, { states: Device[]; bot: boolean; }>();
    let selected: string | null | undefined;
    let owner: string | undefined;
    let live = true;
    function invalidate(id?: string) {
        for (const { handle } of surfaces) {
            try { handle?.update?.(id); } catch { }
        }
    }
    function clear() {
        owner = undefined;
        cache.clear();
        invalidate();
    }
    function place() {
        if (!live || !settings.platformIndicatorsEnabled) return;
        try {
            const here = ui.currentPlace?.();
            const id = here?.currentUserId;
            if (!isSnowflake(id) || (selected !== undefined && selected !== id)
                || (host.discord?.foregroundUser && host.discord.foregroundUser() !== id)) return;
            return { id, guild: here?.guildId };
        } catch { }
    }
    function render({ userId, currentUserId }: User) {
        const here = place();
        if (!here || owner !== here.id || (currentUserId != null && currentUserId !== here.id)) return null;
        const entry = cache.get(userId);
        if (!entry || (entry.bot && !settings.platformIndicatorsBots)) return null;
        return {
            text: entry.states.map(({ platform }) => platform.label).join(" · "),
            icons: entry.states.map(({ platform, state }) => ({ svg: platform.svg, color: color(platform.key, state) }))
        };
    }
    function refresh() {
        if (!live) return;
        for (const surface of surfaces) {
            const enabled = settings.platformIndicatorsEnabled && settings[surface.key];
            if (enabled && !surface.handle) surface.handle = surface.add({ render });
            else if (!enabled && surface.handle) {
                surface.handle();
                surface.handle = undefined;
            }
        }
        if (!settings.platformIndicatorsEnabled || !surfaces.some(s => s.handle)) clear();
        else invalidate();
    }
    function color(key: string, state: keyof typeof colors) {
        return key === "mobile" && !settings.platformIndicatorsMobileColor ? colors.online : colors[state];
    }
    host.hook(gateway.presenceUpdate, {
        after(event, ok) {
            const id = event?.user?.id;
            if (!live || ok !== true || !settings.platformIndicatorsEnabled || !isSnowflake(id) || !surfaces.some(s => s.handle)) return;
            const here = place();
            if (!here || (event.guild_id != null && (!isSnowflake(event.guild_id) || event.guild_id !== here.guild))) return;
            if (owner !== here.id) {
                if (owner) clear();
                owner = here.id;
            }
            const previous = cache.get(id);
            const bot = event.user?.bot ?? previous?.bot ?? false;
            const states = available(event.status) ? platforms.flatMap(platform => {
                const state = event.client_status?.[platform.key];
                return available(state) ? [{ platform, state }] : [];
            }) : [];
            if (!states.length) {
                if (cache.delete(id)) invalidate(id);
                return;
            }
            if (previous?.bot === bot && previous.states.length === states.length
                && states.every(({ platform, state }, i) => previous.states[i].platform === platform && previous.states[i].state === state)) return;
            if (!previous && cache.size >= 4096) {
                const oldest = cache.keys().next().value;
                if (oldest) { cache.delete(oldest); invalidate(oldest); }
            }
            cache.set(id, { states, bot });
            invalidate(id);
        }
    });
    if (gateway.ready != null) host.hook(gateway.ready, { after(_, ok) { if (ok && live) clear(); } });
    host.onAccountSwitch(id => { selected = id; clear(); });
    host.onUnload(() => {
        live = false;
        cache.clear();
        for (const surface of surfaces) surface.handle?.();
    });
    return { title: "PlatformIndicators", description: "Affiche les appareils indiqués par Discord pour les utilisateurs en ligne.", refresh };
}
