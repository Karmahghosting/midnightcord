/*
 * Midnightcord port of the StealthMode plugin.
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

interface ButtonRemover {
    (): void;
    update(patch: ButtonPatch): void;
}

type AddButton = (options: ButtonOptions) => ButtonRemover;
type Visibility = "visible" | "hidden";

interface Host<UI> {
    ui: UI;
    settings: {
        define(schema: { stealthModeVisibility: {
            type: "select";
            title: string;
            default: Visibility;
            options: readonly { label: string; value: Visibility; }[];
            onChange(): void;
        }; }): { stealthModeVisibility: Visibility; };
    };
    onUnload?(cleanup: () => void): void;
}

interface Entry {
    add: AddButton;
    options: ButtonOptions;
    mounted?: { remove: ButtonRemover; };
}

const buttonMethods = new Set<PropertyKey>(["addComposerButton", "addHeaderButton", "addAccountButton", "addServerListButton"]);

export function registerStealthMode<UI extends {
    addComposerButton?: AddButton;
    addShortcut?(options: { key: string; ctrl: boolean; shift: boolean; run(): void; }): () => void;
}>(host: Host<UI>) {
    const rawUi = host.ui;
    if (typeof rawUi.addComposerButton !== "function" || typeof host.onUnload !== "function") return;

    const entries = new Set<Entry>();
    const visibilityListeners = new Set<(hidden: boolean) => void>();
    let active = true;
    let initialized = false;
    let hidden = false;
    const settings = host.settings.define({
        stealthModeVisibility: {
            type: "select", title: "Mode discret Midnightcord", default: "visible",
            options: [{ label: "Boutons visibles", value: "visible" }, { label: "Boutons masqués", value: "hidden" }],
            onChange: refresh
        }
    });

    function mount(entry: Entry) {
        if (entry.mounted) return;
        const mounted = { remove: entry.add({
            ...entry.options,
            onPress(context) {
                if (active && !hidden && entry.mounted === mounted) entry.options.onPress(context);
            }
        }) };
        entry.mounted = mounted;
    }

    function unmount(entry: Entry) {
        const { mounted } = entry;
        entry.mounted = undefined;
        mounted?.remove?.();
    }

    function refresh() {
        if (!active) return;
        initialized = true;
        const nextHidden = settings.stealthModeVisibility === "hidden";
        const changed = nextHidden !== hidden;
        hidden = nextHidden;
        for (const entry of entries) {
            try {
                if (hidden) unmount(entry);
                else mount(entry);
            } catch { }
        }
        if (!changed) return;
        for (const listener of visibilityListeners) {
            try { listener(hidden); } catch { }
        }
    }

    function setVisibility(visibility: Visibility) {
        if (!active) return;
        settings.stealthModeVisibility = visibility;
        refresh();
    }

    function addEntry(add: AddButton, options: ButtonOptions) {
        const entry: Entry = { add, options: { ...options } };
        if (active) {
            entries.add(entry);
            if (initialized && !hidden) {
                try { mount(entry); }
                catch (error) {
                    entries.delete(entry);
                    throw error;
                }
            }
        }
        return Object.assign(() => {
            entries.delete(entry);
            unmount(entry);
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

    // Only registrations made through the Midnightcord facade are managed.
    const ui = new Proxy(Object.create(null) as UI, {
        get(_target, key) {
            const value = Reflect.get(rawUi, key, rawUi);
            if (typeof value !== "function") return value;
            const bound = value.bind(rawUi);
            if (buttonMethods.has(key)) return (options: ButtonOptions) => addEntry(bound, options);
            return bound;
        }
    });

    let removeShortcut: (() => void) | undefined;
    if (typeof rawUi.addShortcut === "function") {
        try {
            removeShortcut = rawUi.addShortcut({
                key: "h", ctrl: true, shift: true,
                run() { if (initialized) setVisibility(hidden ? "visible" : "hidden"); }
            });
        } catch { }
    }

    host.onUnload(() => {
        if (!active) return;
        active = false;
        try { removeShortcut?.(); } catch { }
        for (const entry of entries) {
            try { unmount(entry); } catch { }
        }
        entries.clear();
        visibilityListeners.clear();
    });

    return {
        ui,
        refresh,
        isHidden: () => hidden,
        onVisibilityChange(listener: (hidden: boolean) => void) {
            if (active) visibilityListeners.add(listener);
            return () => { visibilityListeners.delete(listener); };
        },
        module: {
            title: "Mode discret",
            description: removeShortcut
                ? "Masque les boutons Midnightcord. Pour les réafficher, utilise Ctrl+Maj+H ou les réglages du plugin dans Sunbird."
                : "Masque les boutons Midnightcord. Pour les réafficher, utilise les réglages du plugin dans Sunbird.",
            buttons: [{
                label: "Masquer les boutons Midnightcord",
                onPress() { setVisibility("hidden"); }
            }]
        }
    };
}
