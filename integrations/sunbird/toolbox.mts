/*
 * Midnightcord port of VencordToolbox.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Action = { label: string; run(): unknown; };
type Ticket = { page?: { revoke(): void; }; };
type Mount = { remove?(): void; };
interface Host {
    themes?: { supported(): boolean; openThemesDir?(): void; reload?(): boolean; };
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): Place;
        addHeaderButton?(options: { label: string; icon: string; onPress(context: Place): void; }): () => void;
        openRevocablePage?(options: {
            title: string;
            sections: { type: "buttons"; buttons: { label: string; onPress(): void; }[]; }[];
            onClose(): void;
        }): { revoke(): void; };
        toast?(message: string): void;
    };
    settings: { define(schema: { toolboxEnabled: Switch; toolboxShowPluginMenu: Switch; }): {
        readonly toolboxEnabled: boolean; readonly toolboxShowPluginMenu: boolean;
    }; };
    onAccountSwitch?(handler: (id: string | null) => void): void;
    onUnload?(handler: () => void): void;
}

const label = "Outils Midnightcord";
const icon = "res://ic_mana_panel_open";

export function registerToolbox(host: Host, defaults: { enabled?: boolean; showPluginMenu?: boolean; } = {},
    actions: (showPlugins: boolean) => Action[], visible: () => boolean) {
    const { ui } = host;
    if (typeof ui.addHeaderButton !== "function" || typeof ui.currentPlace !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.openRevocablePage !== "function"
        || !host.onAccountSwitch || !host.onUnload) return;
    const mount = ui.addHeaderButton.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    let account: string | null | undefined;
    let active = true;
    let button: Mount | undefined;
    let current: Ticket | undefined;

    function close() {
        const previous = current;
        current = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    const settings = host.settings.define({
        toolboxEnabled: { type: "switch", title: "Afficher les outils Midnightcord dans l’en-tête", default: defaults.enabled === true, onChange: refresh },
        toolboxShowPluginMenu: { type: "switch", title: "Inclure le menu des plugins dans les outils", default: defaults.showPluginMenu !== false, onChange: close }
    });

    function themeActions(): Action[] {
        const { themes } = host;
        const available: Action[] = [];
        try {
            if (!themes?.supported()) return available;
            if (themes.openThemesDir) available.push({
                label: "Ouvrir le dossier des thèmes",
                run() { if (themes.supported()) themes.openThemesDir?.(); }
            });
            if (themes.reload) available.push({
                label: "Recharger le thème actif",
                run() {
                    if (!themes.supported()) return;
                    const reloaded = themes.reload?.();
                    ui.toast?.(reloaded ? "Thème rechargé." : "Aucun thème local à recharger.");
                }
            });
        } catch { }
        return available;
    }

    function refresh() {
        if (!active || !settings.toolboxEnabled || !visible()) {
            close();
            const old = button;
            button = undefined;
            try { old?.remove?.(); } catch { }
            return;
        }
        if (button) return;
        const handle: Mount = {};
        button = handle;
        try {
            handle.remove = mount({ label, icon, onPress(context) {
                if (button !== handle || !visible()) return;
                if (current) return close();
                const id = resolveSunbirdCommandAccount(ui, context);
                if (!id || (account !== undefined && account !== id)) return;
                const valid = () => active && button === handle && settings.toolboxEnabled && visible()
                    && (account === undefined || account === id) && resolveSunbirdCommandAccount(ui, context) === id;
                const ticket: Ticket = {};
                const buttons = [...actions(settings.toolboxShowPluginMenu), ...themeActions()].map(action => ({
                    label: action.label,
                    async onPress() {
                        if (current !== ticket) return;
                        close();
                        if (!valid()) return;
                        try { await action.run(); }
                        catch { if (valid()) ui.toast?.("Impossible d’ouvrir cette action."); }
                    }
                }));
                if (!buttons.length) return ui.toast?.("Aucun outil disponible.");
                current = ticket;
                try {
                    const page = open({
                        title: label, sections: [{ type: "buttons", buttons }],
                        onClose() { if (current === ticket) current = undefined; }
                    });
                    if (current === ticket && valid()) ticket.page = page;
                    else { if (current === ticket) current = undefined; page.revoke(); }
                } catch {
                    if (current === ticket) close();
                    if (valid()) ui.toast?.("Impossible d’ouvrir les outils Midnightcord.");
                }
            } });
        } catch { button = undefined; }
    }

    host.onAccountSwitch(id => { account = id; close(); });
    host.onUnload(() => { active = false; refresh(); });
    return { title: "VencordToolbox", description: "Accède aux actions rapides de Midnightcord depuis l’en-tête du salon.", refresh };
}
