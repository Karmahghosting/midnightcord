/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { frenchLocale } from "./auto-translate-midnightcord.mts";

const backpackIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24">
    <path fill="currentColor" d="M3.3 15.7a1 1 0 0 0 1.4 0L12 8.42l7.3 7.3a1 1 0 0 0 1.4-1.42l-8-8a1 1 0 0 0-1.4 0l-8 8a1 1 0 0 0 0 1.42Z"/>
</svg>`;
const backpackOpenIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24">
    <path fill="currentColor" d="M3.3 8.3a1 1 0 0 1 1.4 0L12 15.58l7.3-7.3a1 1 0 0 1 1.4 1.42l-8 8a1 1 0 0 1-1.4 0l-8-8a1 1 0 0 1 0-1.42Z"/>
</svg>`;

const filters = [
    { key: "all", label: "all" },
    { key: "enabled", label: "enabledFilter" },
    { key: "disabled", label: "disabledFilter" }
];
const orders = [
    { key: "name", label: "nameAsc" },
    { key: "reverse", label: "nameDesc" },
    { key: "enabled", label: "enabledFirst" },
    { key: "original", label: "backpackOrder" }
];

export function registerBackpack(host, modules, stealth, readModuleState, management) {
    const readLocale = management?.locale ?? frenchLocale;
    let active = true;
    let page;
    let settingsPage = false;
    let pageGeneration = 0;
    let composerOpen = false;
    let packedCount = 0;
    let removeComposer;
    let unsubscribePackedCount;
    const composerOnClose = host.ui.supportsRevocablePageOnClose === true && typeof host.ui.openRevocablePage === "function";

    function updateComposer() {
        try {
            removeComposer?.update?.({
                icon: composerOpen ? backpackOpenIcon : backpackIcon,
                label: packedCount ? `Backpack (${packedCount})` : "Backpack"
            });
        } catch { }
    }

    function setComposerOpen(open) {
        if (composerOpen === open) return;
        composerOpen = open;
        updateComposer();
    }

    function release(handle) {
        try {
            if (typeof handle?.revoke === "function") handle.revoke();
            else handle?.close?.();
        } catch { }
    }

    function closePage(resetComposer = true) {
        pageGeneration++;
        const previous = page;
        page = undefined;
        settingsPage = false;
        release(previous);
        if (resetComposer) setComposerOpen(false);
    }

    function open(context, view, fromSettings = false) {
        if (!active || (!fromSettings && stealth?.isHidden())) return;
        const { label, language } = readLocale();
        closePage(fromSettings || !composerOnClose);
        const generation = pageGeneration;
        const current = () => active && pageGeneration === generation && (fromSettings || !stealth?.isHidden());
        const go = next => { if (current()) open(context, next, fromSettings); };
        const mount = options => {
            if (!current()) return;
            settingsPage = fromSettings;
            const revocable = composerOnClose || fromSettings && typeof host.ui.openRevocablePage === "function";
            try {
                const onClose = () => {
                    if (pageGeneration !== generation) return;
                    pageGeneration++;
                    page = undefined;
                    settingsPage = false;
                    setComposerOpen(false);
                };
                const opened = revocable ? host.ui.openRevocablePage({ ...options, ...(composerOnClose && { onClose }) }) : host.ui.openPage(options);
                if (!current()) return release(opened);
                page = opened;
                if (composerOnClose && !fromSettings) setComposerOpen(typeof opened?.revoke === "function" || typeof opened?.close === "function");
            } catch {
                if (current()) closePage();
            }
        };
        if (!fromSettings) for (const module of modules) module.observeAccount?.(context, () => go(view));
        if (view?.pickingOrder) {
            const { pickingOrder, ...catalog } = view;
            mount({
                title: label("sortModules"),
                sections: [
                    { type: "buttons", buttons: [{ label: label("backToModules"), onPress: () => go(catalog) }] },
                    { type: "buttons", buttons: orders.map(({ key, label: order }) => ({
                        label: label(order) + (key === view.order ? " ✓" : ""),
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
                const byName = a.module.title.localeCompare(b.module.title, language);
                return view.order === "reverse" ? -byName : byName;
            });
        }
        const packedButtons = [];
        const sections = shown.flatMap(({ module, enabled }) => {
            const { title, description } = module;
            const sections = [];
            const state = view && typeof enabled === "boolean" ? label(enabled ? "enabled" : "disabled") : "";
            const detail = [description, state].filter(Boolean).join("\n");
            if (detail) sections.push({ type: "text", title, text: detail });
            const buttons = [];
            for (const { packed, ...button } of (fromSettings ? [] : module.buttons ?? [])) {
                const target = packed && !view ? packedButtons : buttons;
                target.push({ ...button, onPress(...args) { if (current()) return button.onPress(...args); } });
            }
            if (buttons.length) sections.push({
                type: "buttons", title: detail ? undefined : title,
                buttons
            });
            const toggle = fromSettings && typeof enabled === "boolean" ? management?.toggleFor?.(module) : undefined;
            if (typeof toggle === "function") sections.push({ type: "buttons", buttons: [{
                label: label(enabled ? "disable" : "enable") + " " + title,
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
                ...(!fromSettings ? [{ label: label("backToBackpack"), onPress: () => go() }] : []),
                { label: label("sort"), onPress: () => go({ ...view, pickingOrder: true }) }
            ] },
            { type: "buttons", title: label("status"), buttons: filters.map(({ key, label: filter }) => ({
                label: label(filter) + (key === view.filter ? " ✓" : ""),
                onPress: () => go({ ...view, filter: key })
            })) }
        ] : readModuleState ? [{
            type: "buttons",
            buttons: [{ label: label("catalogue"), onPress: () => go({ filter: "all", order: "name" }) }]
        }] : [];
        mount({
            title: view ? label("catalogue") : "Midnightcord Backpack",
            sections: [
                ...(packedButtons.length ? [{ type: "buttons", title: label("packed"), buttons: packedButtons }] : []),
                ...navigation, ...(sections.length || packedButtons.length ? sections : [{
                    type: "text", text: label(view ? "emptyFilter" : "emptyBackpack")
                }])
            ]
        });
    }

    const stopWatching = stealth?.onVisibilityChange(hidden => { if (hidden && !settingsPage) closePage(); });
    host.onAccountSwitch?.(closePage);
    function stop() {
        if (!active) return;
        active = false;
        stopWatching?.();
        unsubscribePackedCount?.();
        unsubscribePackedCount = undefined;
        closePage();
    }
    host.onUnload?.(stop);
    removeComposer = host.ui.addComposerButton({
        icon: backpackIcon,
        label: "Backpack",
        onPress(context) {
            if (composerOpen) closePage();
            else open(context);
        }
    });
    unsubscribePackedCount = management?.subscribePackedCount?.(count => {
        if (!active || count === packedCount || !Number.isSafeInteger(count) || count < 0) return;
        packedCount = count;
        updateComposer();
    });
    management?.connect?.(() => open(undefined, { filter: "all", order: "name" }, true));
    return Object.assign(() => { stop(); removeComposer?.(); }, typeof removeComposer?.update === "function"
        ? { update: patch => removeComposer.update(patch) } : {});
}
