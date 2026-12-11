/*
 * Midnightcord port of the DisableCallIdle plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const timers = ["dmCall", "guildAfk"] as const;
type IdleTimer = typeof timers[number];

interface Host {
    settings: {
        define(schema: {
            disableCallIdleEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly disableCallIdleEnabled: boolean; };
    };
    ui: { disableCallIdle?(timer: IdleTimer): () => void; };
    onUnload?(cleanup: () => void): void;
}

export function registerDisableCallIdle(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.disableCallIdle !== "function" || typeof host.onUnload !== "function") return;

    const activeTimers = new Map<IdleTimer, () => void>();
    let active = true;
    const settings = host.settings.define({
        disableCallIdleEnabled: {
            type: "switch", title: "Garder les appels ouverts en cas d’inactivité",
            default: defaults.enabled === true, onChange: refresh
        }
    });

    function release() {
        for (const [timer, remove] of activeTimers) {
            activeTimers.delete(timer);
            try { remove(); } catch { }
        }
    }

    function refresh() {
        if (!active || settings.disableCallIdleEnabled !== true) {
            release();
            return;
        }
        for (const timer of timers) {
            if (activeTimers.has(timer)) continue;
            try {
                const remove = ui.disableCallIdle?.(timer);
                if (typeof remove === "function") activeTimers.set(timer, remove);
            } catch { }
        }
    }

    host.onUnload(() => {
        active = false;
        release();
    });

    return {
        title: "Appels en cas d’inactivité",
        description: "Désactive la déconnexion des appels privés en solo et le déplacement ou la déconnexion AFK en vocal quand Sunbird le permet.",
        refresh
    };
}
