/*
 * Midnightcord port of NoPendingCount using Sunbird's native badge controls.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type Count = "friendRequests" | "messageRequests";
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Settings = {
    noPendingCountEnabled: boolean;
    noPendingCountFriendRequests: boolean;
    noPendingCountMessageRequests: boolean;
};

interface Host {
    settings: { define(schema: Record<keyof Settings, Switch>): Readonly<Settings>; };
    ui: { hideCount?(count: Count): () => void; };
    onUnload?(cleanup: () => void): void;
}

interface Preferences {
    enabled?: boolean;
    hideFriendRequestsCount?: boolean;
    hideMessageRequestsCount?: boolean;
}

export function registerNoPendingCount(host: Host, defaults: Preferences = {}) {
    if (typeof host.ui.hideCount !== "function" || typeof host.onUnload !== "function") return;
    const hideCount = host.ui.hideCount.bind(host.ui);

    const hidden = new Map<Count, () => void>();
    let active = true;
    const settings = host.settings.define({
        noPendingCountEnabled: {
            type: "switch", title: "Masquer les compteurs des demandes", default: defaults.enabled === true, onChange: refresh
        },
        noPendingCountFriendRequests: {
            type: "switch", title: "Compteur des demandes d’amis",
            default: defaults.hideFriendRequestsCount !== false, onChange: refresh
        },
        noPendingCountMessageRequests: {
            type: "switch", title: "Compteur des demandes de messages",
            default: defaults.hideMessageRequestsCount !== false, onChange: refresh
        }
    });

    function update(count: Count, hide: boolean) {
        const restore = hidden.get(count);
        if (hide && !restore) {
            try {
                const undo = hideCount(count);
                if (typeof undo === "function") hidden.set(count, undo);
            } catch { }
        } else if (!hide && restore) {
            hidden.delete(count);
            try { restore(); } catch { }
        }
    }

    function refresh() {
        if (!active) return;
        const enabled = settings.noPendingCountEnabled === true;
        update("friendRequests", enabled && settings.noPendingCountFriendRequests === true);
        update("messageRequests", enabled && settings.noPendingCountMessageRequests === true);
    }

    host.onUnload(() => {
        active = false;
        update("friendRequests", false);
        update("messageRequests", false);
    });

    return {
        title: "NoPendingCount",
        description: "Masque les compteurs des demandes d’amis et de messages. Les demandes restent accessibles.",
        refresh
    };
}
