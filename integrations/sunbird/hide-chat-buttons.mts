/*
 * Midnightcord port of the HideChatButtons plugin.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface UiContext {
    channelId: string | null;
    currentUserId: string | null;
    reply(text: string): string;
}

interface ButtonOptions {
    icon: string;
    label: string;
    priority?: number;
    tint?: number;
    onPress(context: UiContext): void;
}

interface ButtonPatch {
    icon?: string;
    label?: string;
    tint?: number | null;
}

type ButtonRemover = (() => void) & { update(patch: ButtonPatch): void; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Key = "hideChatButtonsEnabled" | "hideChatButtonsOpen" | "hideChatButtonsColor";

interface Host<UI> {
    ui: UI;
    settings: { define(schema: Record<Key, Switch>): Readonly<Record<Key, boolean>>; };
    onUnload?(cleanup: () => void): void;
}

interface Entry {
    options: ButtonOptions;
    mounted?: { remove: ButtonRemover; };
}

const eye = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const eyeOff = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 3 18 18M10.6 10.7a2 2 0 0 0 2.7 2.7M9.8 5.2A9.7 9.7 0 0 1 12 5c6.4 0 10 7 10 7a15.4 15.4 0 0 1-3.5 4.5M6.1 6.1A15.7 15.7 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 5-1.4"/></svg>';
const openTint = 0xffc32a32;

export function registerHideChatButtons<UI extends {
    addComposerButton?(options: ButtonOptions): ButtonRemover;
}>(host: Host<UI>, defaults: { enabled?: boolean; open?: boolean; color?: boolean; } = {}) {
    const rawUi = host.ui;
    if (typeof rawUi.addComposerButton !== "function" || typeof host.onUnload !== "function") return;

    const addNativeButton = rawUi.addComposerButton.bind(rawUi);
    const entries = new Set<Entry>();
    let active = true;
    let initialized = false;
    let enabled = false;
    let defaultOpen = false;
    let opened = false;
    let toggle: { remove: ButtonRemover; opened: boolean; tint: number | null; } | undefined;
    const settings = host.settings.define({
        hideChatButtonsEnabled: {
            type: "switch", title: "Regrouper les boutons Midnightcord du composeur", default: defaults.enabled === true, onChange: refresh
        },
        hideChatButtonsOpen: {
            type: "switch", title: "Ouvrir le groupe du composeur par défaut", default: defaults.open === true, onChange: refresh
        },
        hideChatButtonsColor: {
            type: "switch", title: "Colorer le bouton lorsque le groupe est ouvert", default: defaults.color === true, onChange: refresh
        }
    });

    function showsButtons() {
        return !enabled || opened;
    }

    function mount(entry: Entry) {
        if (entry.mounted) return;
        const mounted = { remove: addNativeButton({
            ...entry.options,
            onPress(context) {
                if (active && showsButtons() && entry.mounted === mounted) entry.options.onPress(context);
            }
        }) };
        entry.mounted = mounted;
    }

    function unmount(entry: Entry) {
        const mounted = entry.mounted;
        entry.mounted = undefined;
        try { mounted?.remove?.(); } catch { }
    }

    function removeToggle() {
        const previous = toggle;
        toggle = undefined;
        try { previous?.remove?.(); } catch { }
    }

    function refreshToggle() {
        if (!active || !initialized || !enabled || !entries.size) {
            removeToggle();
            return;
        }
        const icon = opened ? eyeOff : eye;
        const label = opened ? "Masquer les boutons du composeur" : "Afficher les boutons du composeur";
        const tint = opened && settings.hideChatButtonsColor === true ? openTint : null;
        try {
            if (toggle) {
                if (toggle.opened === opened && toggle.tint === tint) return;
                toggle.remove?.update?.({ icon, label, tint });
                toggle.opened = opened;
                toggle.tint = tint;
                return;
            }
            const current = { opened, tint, remove: addNativeButton({
                icon, label, ...(tint !== null && { tint }),
                onPress() {
                    if (!active || toggle !== current) return;
                    opened = !opened;
                    refresh();
                }
            }) };
            toggle = current;
        } catch { }
    }

    function refresh() {
        if (!active) return;
        const nextEnabled = settings.hideChatButtonsEnabled === true;
        const nextDefaultOpen = settings.hideChatButtonsOpen === true;
        if (!initialized || nextEnabled !== enabled || nextDefaultOpen !== defaultOpen) opened = nextDefaultOpen;
        initialized = true;
        enabled = nextEnabled;
        defaultOpen = nextDefaultOpen;
        for (const entry of entries) {
            try {
                if (showsButtons()) mount(entry);
                else unmount(entry);
            } catch { }
        }
        refreshToggle();
    }

    function addEntry(options: ButtonOptions) {
        const entry: Entry = { options: { ...options } };
        if (active) {
            entries.add(entry);
            if (initialized && showsButtons()) {
                try { mount(entry); }
                catch (error) {
                    entries.delete(entry);
                    throw error;
                }
            }
            refreshToggle();
        }
        return Object.assign(() => {
            entries.delete(entry);
            unmount(entry);
            refreshToggle();
        }, {
            update(patch: ButtonPatch) {
                if (!entries.has(entry)) return;
                if (patch.icon !== undefined) entry.options.icon = patch.icon;
                if (patch.label !== undefined) entry.options.label = patch.label;
                if (patch.tint === null) delete entry.options.tint;
                else if (patch.tint !== undefined) entry.options.tint = patch.tint;
                entry.mounted?.remove?.update?.(patch);
            }
        });
    }

    // Chaining this facade below Compact keeps the eye out of Backpack's compact action list.
    const ui = new Proxy(Object.create(null) as UI, {
        get(_target, key) {
            if (key === "addComposerButton") return addEntry;
            const value = Reflect.get(rawUi, key, rawUi);
            return typeof value === "function" ? value.bind(rawUi) : value;
        }
    });

    host.onUnload(() => {
        if (!active) return;
        active = false;
        removeToggle();
        for (const entry of entries) unmount(entry);
        entries.clear();
    });

    return {
        ui, refresh,
        module: {
            title: "Boutons du composeur",
            description: "Un bouton permet de masquer ou d’afficher les outils Midnightcord du composeur. Backpack reste accessible."
        }
    };
}
