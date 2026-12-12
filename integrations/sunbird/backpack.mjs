/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const backpackIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24">
    <path fill="currentColor" d="M3.3 15.7a1 1 0 0 0 1.4 0L12 8.42l7.3 7.3a1 1 0 0 0 1.4-1.42l-8-8a1 1 0 0 0-1.4 0l-8 8a1 1 0 0 0 0 1.42Z"/>
</svg>`;

const filters = [
    { key: "all", label: "Tous" },
    { key: "enabled", label: "Activés" },
    { key: "disabled", label: "Désactivés" }
];
const orders = [
    { key: "name", label: "Nom A–Z" },
    { key: "reverse", label: "Nom Z–A" },
    { key: "enabled", label: "Activés d’abord" },
    { key: "original", label: "Ordre du Backpack" }
];

export function registerBackpack(host, modules, stealth, readModuleState, management) {
    let active = true;
    let page;
    let settingsPage = false;
    let pageGeneration = 0;

    function release(handle, fromSettings) {
        try {
            if (fromSettings && typeof handle?.revoke === "function") handle.revoke();
            else handle?.close?.();
        } catch { }
    }

    function closePage() {
        pageGeneration++;
        const previous = page;
        const fromSettings = settingsPage;
        page = undefined;
        settingsPage = false;
        release(previous, fromSettings);
    }

    function open(context, view, fromSettings = false) {
        if (!active || (!fromSettings && stealth?.isHidden())) return;
        closePage();
        const generation = pageGeneration;
        const current = () => active && pageGeneration === generation && (fromSettings || !stealth?.isHidden());
        const go = next => { if (current()) open(context, next, fromSettings); };
        const mount = options => {
            if (!current()) return;
            settingsPage = fromSettings;
            const opened = fromSettings && typeof host.ui.openRevocablePage === "function"
                ? host.ui.openRevocablePage(options) : host.ui.openPage(options);
            if (current()) page = opened;
            else release(opened, fromSettings);
        };
        if (!fromSettings) for (const module of modules) module.observeAccount?.(context, () => go(view));
        if (view?.pickingOrder) {
            const { pickingOrder, ...catalog } = view;
            mount({
                title: "Trier les modules",
                sections: [
                    { type: "buttons", buttons: [{ label: "Retour aux modules", onPress: () => go(catalog) }] },
                    { type: "buttons", buttons: orders.map(({ key, label }) => ({
                        label: key === view.order ? label + " ✓" : label,
                        onPress: () => go({ ...catalog, order: key })
                    })) }
                ]
            });
            return;
        }
        const entries = modules.map(module => ({ module, enabled: view ? readModuleState?.(module) : undefined }));
        const shown = view ? entries.filter(({ enabled }) =>
            view.filter === "all" || enabled === (view.filter === "enabled")) : entries;
        if (view && view.order !== "original") {
            shown.sort((a, b) => {
                if (view.order === "enabled" && (a.enabled === true) !== (b.enabled === true)) return a.enabled === true ? -1 : 1;
                const byName = a.module.title.localeCompare(b.module.title, "fr");
                return view.order === "reverse" ? -byName : byName;
            });
        }
        const sections = shown.flatMap(({ module, enabled }) => {
            const { title, description } = module;
            const sections = [];
            const state = view && typeof enabled === "boolean" ? enabled ? "Activé" : "Désactivé" : "";
            const detail = [description, state].filter(Boolean).join("\n");
            if (detail) sections.push({ type: "text", title, text: detail });
            const buttons = fromSettings ? [] : module.buttons;
            if (buttons?.length) sections.push({
                type: "buttons", title: detail ? undefined : title,
                buttons: buttons.map(button => ({
                    ...button,
                    onPress(...args) { if (current()) return button.onPress(...args); }
                }))
            });
            const toggle = fromSettings && typeof enabled === "boolean" ? management?.toggleFor?.(module) : undefined;
            if (typeof toggle === "function") sections.push({ type: "buttons", buttons: [{
                label: (enabled ? "Désactiver " : "Activer ") + title,
                onPress() {
                    if (!current() || readModuleState?.(module) !== enabled) return;
                    try { if (toggle(!enabled) === true) go(view); } catch { }
                }
            }] });
            if (!sections.length) sections.push({ type: "text", text: title });
            return sections;
        });

        const navigation = view ? [
            { type: "buttons", buttons: [
                ...(!fromSettings ? [{ label: "Retour au Backpack", onPress: () => go() }] : []),
                { label: "Trier", onPress: () => go({ ...view, pickingOrder: true }) }
            ] },
            { type: "buttons", title: "État", buttons: filters.map(({ key, label }) => ({
                label: key === view.filter ? label + " ✓" : label,
                onPress: () => go({ ...view, filter: key })
            })) }
        ] : readModuleState ? [{
            type: "buttons",
            buttons: [{ label: "Modules de Midnightcord", onPress: () => go({ filter: "all", order: "name" }) }]
        }] : [];
        mount({
            title: view ? "Modules de Midnightcord" : "Midnightcord Backpack",
            sections: [...navigation, ...(sections.length ? sections : [{
                type: "text", text: view ? "Aucun module pour ce filtre." : "Aucun outil Midnightcord disponible."
            }])]
        });
    }

    const stopWatching = stealth?.onVisibilityChange(hidden => { if (hidden && !settingsPage) closePage(); });
    host.onAccountSwitch?.(closePage);
    function stop() {
        if (!active) return;
        active = false;
        stopWatching?.();
        closePage();
    }
    host.onUnload?.(stop);
    const removeComposer = host.ui.addComposerButton({
        icon: backpackIcon,
        label: "Backpack",
        onPress(context) { open(context); }
    });
    management?.connect?.(() => open(undefined, { filter: "all", order: "name" }, true));
    return Object.assign(() => { stop(); removeComposer?.(); }, typeof removeComposer?.update === "function"
        ? { update: patch => removeComposer.update(patch) } : {});
}
