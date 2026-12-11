/*
 * Midnightcord port of the ServerListIndicators plugin.
 * Copyright (c) 2022 Sofia Lima
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

type Mode = "friends" | "servers" | "both";
type Button = { (): void; update(patch: { label: string; }): void; };
type Settings = { readonly serverListIndicatorsEnabled: boolean; readonly serverListIndicatorsMode: Mode; };
interface Host {
    settings: {
        define(schema: {
            serverListIndicatorsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            serverListIndicatorsMode: {
                type: "select"; title: string; default: Mode;
                options: readonly { label: string; value: Mode; }[]; onChange(): void;
            };
        }): Settings;
    };
    ui: { addServerListButton?(options: { label: string; onPress(): void; }): Button; };
    getOnlineFriendCount?(): Promise<number | null>;
    getServerCount?(): Promise<number | null>;
    sleep?(milliseconds: number): Promise<void>;
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (userId: string) => void): void;
}

function indicatorMode(mode: unknown): Mode {
    if (mode === "servers" || mode === 1) return "servers";
    if (mode === "both" || mode === 3) return "both";
    return "friends";
}

function counterLabel(mode: Mode, online: string | number, servers: string | number) {
    const friendsLabel = `${online} en ligne`;
    const serversLabel = `${servers} ${servers === 1 ? "serveur" : "serveurs"}`;
    return mode === "friends" ? friendsLabel : mode === "servers" ? serversLabel : `${friendsLabel}\n${serversLabel}`;
}

export function registerServerListIndicators(host: Host, defaults: { enabled?: boolean; mode?: Mode | number; } = {}) {
    if (typeof host.ui.addServerListButton !== "function" || typeof host.getOnlineFriendCount !== "function"
        || typeof host.getServerCount !== "function"
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const addButton = host.ui.addServerListButton.bind(host.ui);
    const getOnlineFriendCount = host.getOnlineFriendCount.bind(host);
    const getServerCount = host.getServerCount.bind(host);
    const sleep = host.sleep.bind(host);
    let active = true;
    let button: Button | undefined;
    let mode: Mode | undefined;
    let generation = 0;
    let loading = false;
    let sleeping = false;

    const settings = host.settings.define({
        serverListIndicatorsEnabled: {
            type: "switch", title: "Afficher les compteurs sous Accueil", default: defaults.enabled === true, onChange: refresh
        },
        serverListIndicatorsMode: {
            type: "select", title: "Compteurs dans la liste des serveurs", default: indicatorMode(defaults.mode), onChange: refresh,
            options: [
                { label: "Amis en ligne", value: "friends" },
                { label: "Serveurs", value: "servers" },
                { label: "Amis en ligne et serveurs", value: "both" }
            ]
        }
    });

    async function count(getCount: () => Promise<number | null>) {
        try {
            const value = await getCount();
            return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : "?";
        } catch { return "?"; }
    }

    function schedule() {
        if (!active || !button || sleeping) return;
        sleeping = true;
        void Promise.resolve().then(() => sleep(30_000)).then(() => {
            sleeping = false;
            void refreshCounts();
        }, () => { sleeping = false; });
    }

    async function refreshCounts() {
        if (!active || !button || !mode || loading) return;
        const current = generation;
        const currentMode = mode;
        loading = true;
        try {
            const [online, servers] = await Promise.all([
                currentMode !== "servers" ? count(getOnlineFriendCount) : "?",
                currentMode !== "friends" ? count(getServerCount) : "?"
            ]);
            if (active && generation === current) button.update({ label: counterLabel(currentMode, online, servers) });
        } catch { }
        finally {
            loading = false;
            if (current !== generation) void refreshCounts();
            else schedule();
        }
    }

    function unmount() {
        const previous = button;
        button = undefined;
        try { previous?.(); } catch { }
    }

    function reload() {
        generation++;
        if (button && mode) {
            try { button.update({ label: counterLabel(mode, "…", "…") }); } catch { }
            void refreshCounts();
        }
    }

    function refresh() {
        if (!active) return;
        const nextMode = settings.serverListIndicatorsEnabled === true ? indicatorMode(settings.serverListIndicatorsMode) : undefined;
        if (!nextMode) {
            mode = undefined;
            generation++;
            unmount();
            return;
        }
        if (mode === nextMode && button) return;
        mode = nextMode;
        if (!button) {
            try {
                const mounted = addButton({
                    label: counterLabel(mode, "…", "…"),
                    onPress() { if (button === mounted) void refreshCounts(); }
                });
                button = mounted;
            } catch { return; }
        }
        reload();
    }

    host.onAccountSwitch(reload);
    host.onUnload(() => {
        active = false;
        mode = undefined;
        unmount();
    });

    return {
        title: "ServerListIndicators",
        description: "Affiche les nombres d’amis en ligne et de serveurs sous Accueil. Appuie sur les compteurs pour actualiser.",
        refresh
    };
}
