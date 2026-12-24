/*
 * Midnightcord port of SpotifyActivityToggle by thororen.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Context = { currentUserId?: string | null; };
type Visual = { label: string; icon: string; tint: number | null; };
type Button = (() => void) & { update(visual: Visual): void; };
type View = {
    panel: boolean; button?: Button; shown?: { account: string; visible: boolean; };
    busy?: boolean; refreshPending?: boolean; revision: number;
};
type Defaults = { enabled?: boolean; location?: "PANEL" | "TOOLBOX"; showAccountButton?: boolean; };

interface Host {
    settings: { define(schema: {
        spotifyActivityToggleEnabled: Switch;
        spotifyActivityToggleShowAccountButton: Switch;
        spotifyActivityToggleManage: { type: "button"; title: string; onPress(): void; inToolbox(): boolean; };
    }): { readonly spotifyActivityToggleEnabled: boolean; readonly spotifyActivityToggleShowAccountButton: boolean; }; };
    discord?: {
        foregroundUser?(): string | null;
        getSpotifyActivityForForeground?(account: string): Promise<boolean>;
        setSpotifyActivityForForeground?(account: string, expected: boolean, visible: boolean): Promise<boolean>;
    };
    ui?: {
        currentPlace?(): Context;
        addAccountButton?(spec: { label: string; icon: string; onPress(context?: Context): void; }): Button;
        choose?(options: { title: string; message: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    gateway?: { ready?: unknown; };
    hook?(signal: unknown, handler: { after(payload: unknown, ok: boolean): void; }): void;
}

const manageLabel = "Gérer la visibilité de mon activité Spotify";
const changed = "La visibilité a changé. Vérifie le nouvel état avant de réessayer.";

function appearance(visible?: boolean): Visual {
    const off = visible === false;
    return {
        label: visible === undefined ? "Vérifier mon activité Spotify" : visible ? "Masquer mon activité Spotify" : "Afficher mon activité Spotify",
        tint: off ? 0xfff23f42 : visible ? 0xff1ed760 : null,
        icon: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">'
            + '<circle cx="12" cy="12" r="9.5"/><path d="M5.7 9q6.7-2.2 12.6 1M6.7 12.2q5.5-1.6 10.4.9M7.8 15.3q4.4-1.1 8.1.8"/>'
            + (off ? '<path stroke-width="2.4" d="M2 22 22 2"/>' : "") + "</svg>"
    };
}

export function registerSpotifyActivityToggle(host: Host, defaults: Defaults = {}) {
    const { discord, ui } = host;
    if (typeof discord?.foregroundUser !== "function" || typeof discord.getSpotifyActivityForForeground !== "function"
        || typeof discord.setSpotifyActivityForForeground !== "function" || typeof ui?.currentPlace !== "function"
        || typeof ui.choose !== "function" || !host.onAccountSwitch || !host.onUnload) return;
    const foreground = discord.foregroundUser.bind(discord);
    const read = discord.getSpotifyActivityForForeground.bind(discord);
    const write = discord.setSpotifyActivityForForeground.bind(discord);
    const place = ui.currentPlace.bind(ui);
    const choose = ui.choose.bind(ui);
    let active = true;
    let expected: string | null | undefined;
    let mounted: View | undefined;
    const writing = new Set<string>();
    const settings = host.settings.define({
        spotifyActivityToggleEnabled: {
            type: "switch", title: "Contrôle de la visibilité de l’activité Spotify",
            default: defaults.enabled === true, onChange: refresh
        },
        spotifyActivityToggleShowAccountButton: {
            type: "switch", title: "Afficher Spotify près du micro ou, si désactivé, dans les outils Midnightcord",
            default: defaults.showAccountButton ?? defaults.location !== "TOOLBOX", onChange: refresh
        },
        spotifyActivityToggleManage: {
            type: "button", title: manageLabel, onPress: manage,
            inToolbox: () => !!mounted && !mounted.button && !!account()
        }
    });

    function account() {
        if (!active || settings.spotifyActivityToggleEnabled !== true) return;
        try {
            const id = place().currentUserId;
            if (isSnowflake(id) && foreground() === id && (expected === undefined || expected === id)) return id;
        } catch { }
    }

    function notify(text: string) { try { ui?.toast?.(text); } catch { } }
    function display(view: View, owner: string, visible?: boolean) {
        view.shown = undefined;
        try {
            view.button?.update(appearance(visible));
            if (visible !== undefined && view.button) view.shown = { account: owner, visible };
        } catch { }
    }

    async function run(view: View, owner: string, action: "read" | "panel" | "manage") {
        const revision = view.revision;
        const current = () => mounted === view && account() === owner && view.revision === revision;
        if (view.busy || writing.has(owner) || !current()) return;
        const previous = view.shown?.account === owner ? view.shown.visible : undefined;
        view.busy = true;
        try {
            const visible = await read(owner);
            if (!current()) return;
            if (typeof visible !== "boolean") throw new Error();
            display(view, owner, visible);
            if (action === "read") return;
            // A panel click applies only the action named by its tooltip.
            if (action === "panel" && previous !== visible) {
                if (previous !== undefined) notify(changed);
                return;
            }
            if (action === "manage") {
                const index = await choose({
                    title: "Activité Spotify",
                    message: visible ? "Ton écoute Spotify est visible dans Discord." : "Ton écoute Spotify est masquée dans Discord.",
                    options: ["Annuler", appearance(visible).label]
                });
                if (index !== 1) return;
            }
            if (!current() || writing.has(owner)) return;
            writing.add(owner);
            try {
                // The SDK returns the final visibility. A false result can be a successful hide.
                const confirmed = await write(owner, visible, !visible);
                if (!current()) return;
                if (typeof confirmed !== "boolean") throw new Error();
                display(view, owner, confirmed);
                if (confirmed === visible) notify("Discord n’a pas confirmé le changement de visibilité.");
                else notify(confirmed ? "Activité Spotify affichée." : "Activité Spotify masquée.");
            } finally {
                writing.delete(owner);
                // A re-mounted button for this same account missed its initial read during the write.
                if (mounted?.button && mounted !== view && account() === owner) void run(mounted, owner, "read");
            }
        } catch {
            if (!current()) return;
            display(view, owner);
            if (action !== "read") notify("Impossible de vérifier l’activité Spotify. Vérifie la connexion du compte à Discord.");
        } finally {
            view.busy = false;
            if (view.refreshPending && mounted === view && account() === owner) {
                view.refreshPending = false;
                void run(view, owner, "read");
            }
        }
    }

    function manage() {
        const owner = account();
        if (owner && mounted) void run(mounted, owner, "manage");
    }

    function refresh() {
        const enabled = active && settings.spotifyActivityToggleEnabled === true;
        const panel = enabled && settings.spotifyActivityToggleShowAccountButton === true;
        if (enabled && mounted?.panel === panel) return;
        unmount();
        if (!enabled) return;
        const view: View = { panel, revision: 0 };
        mounted = view;
        if (!panel || !ui?.addAccountButton) return;
        try {
            const { icon, label } = appearance();
            const button = ui.addAccountButton({
                icon, label,
                onPress(context) {
                    const owner = account();
                    if (!owner || mounted !== view || (context?.currentUserId != null && context.currentUserId !== owner)) return;
                    void run(view, owner, "panel");
                }
            });
            if (typeof button?.update !== "function") { button?.(); return; }
            view.button = button;
            const owner = account();
            if (owner) void run(view, owner, "read");
        } catch { /* The settings and Backpack actions remain available. */ }
    }

    function unmount() {
        const previous = mounted;
        mounted = undefined;
        try { previous?.button?.(); } catch { }
    }

    function observeReady(signal: unknown) {
        if (signal == null || typeof host.hook !== "function") return;
        try {
            host.hook(signal, { after(payload, ok) {
                const view = mounted;
                const owner = account();
                if (!view || !owner || ok !== true || !payload || typeof payload !== "object") return;
                if ((payload as { user?: { id?: string; }; }).user?.id !== owner || writing.has(owner)) return;
                view.revision++;
                display(view, owner);
                if (view.busy) view.refreshPending = true;
                else if (view.button) void run(view, owner, "read");
            } });
        } catch { }
    }

    observeReady(host.gateway?.ready);
    host.onAccountSwitch(id => { expected = id; unmount(); refresh(); });
    host.onUnload(() => { active = false; unmount(); });
    refresh();
    return {
        title: "SpotifyActivityToggle", refresh,
        description: "Affiche ou masque ton écoute Spotify sur le compte Discord actif.",
        buttons: [{ label: manageLabel, onPress: manage }]
    };
}
