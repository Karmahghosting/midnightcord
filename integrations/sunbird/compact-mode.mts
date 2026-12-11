/*
 * Midnightcord port of the CompactMode plugin.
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
type Layout = "expanded" | "compact";

interface Host<UI> {
    ui: UI;
    settings: {
        define(schema: { compactModeLayout: {
            type: "select";
            title: string;
            default: Layout;
            options: readonly { label: string; value: Layout; }[];
            onChange(): void;
        }; }): { compactModeLayout: Layout; };
    };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

interface Entry {
    add: AddButton;
    options: ButtonOptions;
    mounted?: { remove: ButtonRemover; };
}

const buttonMethods = new Set<PropertyKey>(["addComposerButton", "addHeaderButton", "addAccountButton"]);

export function registerCompactMode<UI extends {
    addComposerButton?: AddButton;
    choose?(options: { title: string; options: string[]; }): Promise<number>;
}>(host: Host<UI>) {
    const rawUi = host.ui;
    if (typeof rawUi.addComposerButton !== "function" || typeof rawUi.choose !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const choose = rawUi.choose.bind(rawUi);
    const entries = new Set<Entry>();
    let active = true;
    let layout: Layout = "expanded";
    let context: UiContext | undefined;
    let refreshPage: (() => void) | undefined;
    let pageGeneration = 0;
    let pending: object | undefined;
    const settings = host.settings.define({
        compactModeLayout: {
            type: "select", title: "Disposition des boutons Midnightcord", default: "expanded",
            options: [{ label: "Boutons séparés", value: "expanded" }, { label: "Dans Backpack", value: "compact" }],
            onChange: refresh
        }
    });

    function mount(entry: Entry) {
        if (entry.mounted) return;
        // A callback queued on an older native button must stop when that button is removed.
        const mounted = { remove: entry.add({
            ...entry.options,
            onPress(current) {
                if (active && entries.has(entry) && entry.mounted === mounted) entry.options.onPress(current);
            }
        }) };
        entry.mounted = mounted;
    }

    function unmount(entry: Entry) {
        entry.mounted?.remove();
        entry.mounted = undefined;
    }

    function refresh() {
        if (!active) return;
        const nextLayout = settings.compactModeLayout === "compact" ? "compact" : "expanded";
        if (layout !== nextLayout) pending = undefined;
        layout = nextLayout;
        for (const entry of entries) {
            try {
                if (layout === "compact") unmount(entry);
                else mount(entry);
            } catch { }
        }
    }

    function addEntry(add: AddButton, options: ButtonOptions) {
        const entry: Entry = { add, options: { ...options } };
        if (active) {
            entries.add(entry);
            if (layout === "expanded") {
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
                entry.mounted?.remove.update(patch);
            }
        });
    }

    // The facade is used only when registering Midnightcord modules. Backpack uses the original SDK UI.
    const ui = new Proxy(Object.create(null) as UI, {
        get(_target, key) {
            const value = Reflect.get(rawUi, key, rawUi);
            if (typeof value !== "function") return value;
            const bound = value.bind(rawUi);
            if (buttonMethods.has(key)) return (options: ButtonOptions) => addEntry(bound, options);
            return bound;
        }
    });

    function invalidateContext() {
        context = undefined;
        refreshPage = undefined;
        pageGeneration++;
        pending = undefined;
    }

    host.onAccountSwitch(invalidateContext);
    host.onUnload(() => {
        active = false;
        invalidateContext();
        for (const entry of entries) {
            try { unmount(entry); } catch { }
        }
        entries.clear();
    });

    async function openActions(pageContext: UiContext, generation: number) {
        if (!active || layout !== "compact" || pending || pageGeneration !== generation) return;
        const actions = [...entries].filter(entry => !entry.mounted);
        if (!actions.length) return;
        const ticket = {};
        pending = ticket;
        try {
            const choice = await choose({ title: "Actions Midnightcord", options: actions.map(entry => entry.options.label) });
            const entry = actions[choice];
            if (active && pending === ticket && pageGeneration === generation && layout === "compact"
                && entry && entries.has(entry) && !entry.mounted) await entry.options.onPress(pageContext);
        } finally {
            if (pending === ticket) pending = undefined;
        }
    }

    return {
        ui,
        refresh,
        invalidateContext,
        module: {
            title: "Mode compact",
            description: "Regroupe les boutons Midnightcord dans Backpack.",
            observeAccount(current: UiContext, reopen?: () => void) {
                invalidateContext();
                context = current;
                refreshPage = reopen;
            },
            get buttons() {
                const pageContext = context;
                const generation = pageGeneration;
                const buttons = [{
                    label: layout === "compact" ? "Afficher les boutons séparément" : "Regrouper les boutons",
                    onPress() {
                        if (!active || pageGeneration !== generation) return;
                        settings.compactModeLayout = layout === "compact" ? "expanded" : "compact";
                        refresh();
                        refreshPage?.();
                    }
                }];
                if (layout === "compact" && pageContext && [...entries].some(entry => !entry.mounted)) {
                    buttons.push({
                        label: "Ouvrir les actions regroupées",
                        onPress: () => { void openActions(pageContext, generation).catch(() => undefined); }
                    });
                }
                return buttons;
            }
        }
    };
}
