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

export function registerBackpack(host, modules, stealth, readModuleState) {
    let active = true;
    let page;
    let pageGeneration = 0;

    function closePage() {
        pageGeneration++;
        const previous = page;
        page = undefined;
        try { previous?.close?.(); } catch { }
    }

    function open(context, view) {
        if (!active || stealth?.isHidden()) return;
        closePage();
        const generation = pageGeneration;
        const current = () => active && pageGeneration === generation && !stealth?.isHidden();
        const reopen = () => { if (current()) open(context, view); };
        const go = next => { if (current()) open(context, next); };
        for (const module of modules) module.observeAccount?.(context, reopen);
        if (view?.pickingOrder) {
            const { pickingOrder, ...catalog } = view;
            page = host.ui.openPage({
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
        const entries = modules.map(module => ({ module, enabled: view ? readModuleState(module) : undefined }));
        const shown = view ? entries.filter(({ enabled }) =>
            view.filter === "all" || enabled === (view.filter === "enabled")) : entries;
        if (view && view.order !== "original") {
            shown.sort((a, b) => {
                if (view.order === "enabled" && (a.enabled === true) !== (b.enabled === true)) return a.enabled === true ? -1 : 1;
                const byName = a.module.title.localeCompare(b.module.title, "fr");
                return view.order === "reverse" ? -byName : byName;
            });
        }
        const sections = shown.flatMap(({ module: { title, description, buttons }, enabled }) => {
            const sections = [];
            const state = view && typeof enabled === "boolean" ? enabled ? "Activé" : "Désactivé" : "";
            const detail = [description, state].filter(Boolean).join("\n");
            if (detail) sections.push({ type: "text", title, text: detail });
            if (buttons?.length) sections.push({
                type: "buttons", title: detail ? undefined : title,
                buttons: buttons.map(button => ({
                    ...button,
                    onPress(...args) { if (current()) return button.onPress(...args); }
                }))
            });
            if (!sections.length) sections.push({ type: "text", text: title });
            return sections;
        });

        const navigation = view ? [
            { type: "buttons", buttons: [
                { label: "Retour au Backpack", onPress: () => go() },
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
        page = host.ui.openPage({
            title: view ? "Modules de Midnightcord" : "Midnightcord Backpack",
            sections: [...navigation, ...(sections.length ? sections : [{
                type: "text", text: view ? "Aucun module pour ce filtre." : "Aucun outil Midnightcord disponible."
            }])]
        });
    }

    stealth?.onVisibilityChange(hidden => { if (hidden) closePage(); });
    host.onAccountSwitch?.(closePage);
    host.onUnload?.(() => {
        active = false;
        closePage();
    });
    return host.ui.addComposerButton({
        icon: backpackIcon,
        label: "Backpack",
        onPress(context) { open(context); }
    });
}
