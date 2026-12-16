/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { frenchLocale } from "./auto-translate-midnightcord.mts";
import { resolveSunbirdCommandAccount, sunbirdAccountLocation } from "./command-account.mts";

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
const cataloguePageSize = 12;
const maxSearchLength = 96;
const unsafeSearch = /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u;
const companionPrefix = "Midnightcord-";
const companionStatus = { enabled: "enabled", disabled: "disabled", unsupported: "pluginUnsupported", failed: "pluginFailed" };

function searchKey(value) {
    return value.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
}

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
    const accountLocation = sunbirdAccountLocation(host);
    const usesForegroundUser = typeof host.discord?.foregroundUser === "function";
    const supportsRevocablePages = typeof host.ui.openRevocablePage === "function";
    const companionModules = Array.isArray(management?.companionModules) ? management.companionModules : [];
    const companions = new Set(companionModules.filter(id =>
        typeof id === "string" && /^Midnightcord-[A-Za-z][A-Za-z0-9-]{0,80}(?![\s\S])/u.test(id)));

    function installedCompanions() {
        if (!companions.size || typeof host.ui.companionPluginStates !== "function") return [];
        try {
            const states = host.ui.companionPluginStates();
            if (!states || typeof states !== "object") return [];
            return [...companions].flatMap(id => {
                if (!Object.hasOwn(states, id)) return [];
                const status = states[id];
                if (typeof status !== "string" || !Object.hasOwn(companionStatus, status)) return [];
                const enabled = status === "enabled" ? true : status === "disabled" ? false : undefined;
                return [{ module: { title: id.slice(companionPrefix.length) + " · Rust", companion: id }, enabled, status }];
            });
        } catch { return []; }
    }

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

    function open(context, view, fromSettings = false, composerPress = false) {
        if (!active || (!fromSettings && stealth?.isHidden())) return;
        const composerPlace = usesForegroundUser && !fromSettings ? accountLocation.currentPlace() : undefined;
        if (composerPlace && ((context?.currentUserId != null && context.currentUserId !== composerPlace.currentUserId)
            || (context?.channelId != null && context.channelId !== composerPlace.channelId))) return;
        const accountReady = !usesForegroundUser || (composerPlace ? composerPlace.currentUserId != null
            : resolveSunbirdCommandAccount(accountLocation, {}) !== null);
        const revocable = supportsRevocablePages && accountReady
            && (fromSettings || host.ui.supportsRevocablePageOnClose === true);
        const composerOnClose = revocable && host.ui.supportsRevocablePageOnClose === true;
        const catalogueSearch = composerOnClose && host.ui.supportsRevocablePageInput === true;
        const compactHome = composerOnClose && management?.packedShortcuts === true;
        const { label, language } = readLocale();
        closePage(fromSettings || !composerOnClose);
        const generation = pageGeneration;
        const current = () => {
            if (!active || pageGeneration !== generation || (!fromSettings && stealth?.isHidden())) return false;
            if (composerPlace) {
                const now = accountLocation.currentPlace();
                if (composerPlace.currentUserId !== now.currentUserId || composerPlace.channelId !== now.channelId) {
                    closePage();
                    return false;
                }
            }
            return true;
        };
        const go = next => { if (current()) open(context, next, fromSettings); };
        let refreshView = () => go(view);
        let anchoredHome;
        const mount = options => {
            if (!current()) return;
            settingsPage = fromSettings;
            try {
                const onClose = () => {
                    if (pageGeneration !== generation) return;
                    pageGeneration++;
                    page = undefined;
                    settingsPage = false;
                    setComposerOpen(false);
                };
                let opened;
                if (compactHome && composerPress && host.ui.supportsComposerPanelAnchor === true
                    && typeof host.ui.showFloatingPanel === "function") {
                    try {
                        const anchored = host.ui.showFloatingPanel({
                            ...options, anchor: "composer", width: 360, maxHeight: 300,
                            minimizable: false, closable: false, onClose
                        });
                        if (typeof anchored?.close === "function") {
                            opened = anchored;
                            anchoredHome = anchored;
                        } else release(anchored);
                    } catch { }
                }
                if (!current()) return release(opened);
                opened ??= revocable ? host.ui.openRevocablePage({ ...options, ...(composerOnClose && { onClose }) }) : host.ui.openPage(options);
                if (!current()) return release(opened);
                page = opened;
                if (composerOnClose && !fromSettings) setComposerOpen(typeof opened?.revoke === "function" || typeof opened?.close === "function");
            } catch {
                if (current()) closePage();
            }
        };
        if (!fromSettings) for (const module of modules) module.observeAccount?.(context, () => {
            if (current()) refreshView();
        });
        const forward = ({ packed, backpackHome, ...button }) => ({
            ...button, onPress(...args) { if (current()) return button.onPress(...args); }
        });
        if (compactHome && !fromSettings && !view) {
            const home = () => {
                const buttons = modules.flatMap(module => module.buttons ?? []);
                const packed = buttons.filter(button => button.packed).map(forward);
                const shortcuts = buttons.filter(button => button.backpackHome).map(forward);
                return {
                    title: "Midnightcord Backpack",
                    sections: [
                        ...(packed.length ? [{ type: "buttons", title: label("packed"), buttons: packed }] : []),
                        { type: "buttons", buttons: [
                            ...shortcuts,
                            { label: label("backpackTools"), onPress: () => go({ tools: true }) },
                            ...(readModuleState ? [{
                                label: label("catalogue"), onPress: () => go({ filter: "all", order: "name" })
                            }] : [])
                        ] }
                    ]
                };
            };
            mount(home());
            if (typeof anchoredHome?.update === "function") refreshView = () => {
                try {
                    if (anchoredHome.update(home())) return;
                } catch { }
                go(view);
            };
            return;
        }
        const toolsOnly = view?.tools === true;
        const catalogue = view && !toolsOnly;
        if (catalogue && view.pickingOrder) {
            const { pickingOrder, ...catalog } = view;
            mount({
                title: label("sortModules"),
                sections: [
                    { type: "buttons", buttons: [{ label: label("backToModules"), onPress: () => go(catalog) }] },
                    { type: "buttons", buttons: orders.map(({ key, label: order }) => ({
                        label: label(order) + (key === view.order ? " ✓" : ""),
                        onPress: () => go({ ...catalog, order: key, page: 0 })
                    })) }
                ]
            });
            return;
        }
        const query = catalogueSearch && catalogue ? view.query ?? "" : "";
        const search = query ? searchKey(query).split(/\s+/u) : [];
        const entries = modules.map(module => ({ module, enabled: catalogue ? readModuleState?.(module) : undefined }));
        if (catalogue && fromSettings && revocable) entries.push(...installedCompanions());
        const matches = catalogue ? entries.filter(({ module, enabled }) => {
            if (view.filter !== "all" && enabled !== (view.filter === "enabled")) return false;
            if (!search.length) return true;
            const text = searchKey([module.title, module.description, management?.classicNameFor?.(module)].filter(Boolean).join(" "));
            return search.every(word => text.includes(word));
        }) : entries;
        if (catalogue && view.order !== "original") {
            matches.sort((a, b) => {
                if (view.order === "enabled" && (a.enabled === true) !== (b.enabled === true)) return a.enabled === true ? -1 : 1;
                const byName = a.module.title.localeCompare(b.module.title, language);
                return view.order === "reverse" ? -byName : byName;
            });
        }
        const lastPage = catalogueSearch && catalogue ? Math.max(0, Math.ceil(matches.length / cataloguePageSize) - 1) : 0;
        const currentPage = Math.min(view?.page ?? 0, lastPage);
        const shown = catalogueSearch && catalogue
            ? matches.slice(currentPage * cataloguePageSize, (currentPage + 1) * cataloguePageSize) : matches;
        const packedButtons = [];
        const sections = shown.flatMap(({ module, enabled, status }) => {
            const { title, description, companion } = module;
            const sections = [];
            const state = status ? label(companionStatus[status])
                : catalogue && typeof enabled === "boolean" ? label(enabled ? "enabled" : "disabled") : "";
            const detail = [description, state].filter(Boolean).join("\n");
            const buttons = [];
            for (const button of (fromSettings || compactHome && catalogue ? [] : module.buttons ?? [])) {
                if (toolsOnly && (button.packed || button.backpackHome)) continue;
                const target = button.packed && !view ? packedButtons : buttons;
                target.push(forward(button));
            }
            if (toolsOnly && !buttons.length) return sections;
            if (detail) sections.push({ type: "text", title, text: detail });
            if (buttons.length) sections.push({
                type: "buttons", title: detail ? undefined : title,
                buttons
            });
            if (companion && status !== "unsupported") sections.push({ type: "buttons", buttons: [{
                label: label("openPluginSettings"), companionPlugin: companion
            }] });
            const toggle = !companion && fromSettings && typeof enabled === "boolean" ? management?.toggleFor?.(module) : undefined;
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

        const navigation = catalogue ? [
            { type: "buttons", buttons: [
                ...(!fromSettings ? [{ label: label("backToBackpack"), onPress: () => go() }] : []),
                { label: label("sort"), onPress: () => go({ ...view, pickingOrder: true }) }
            ] },
            { type: "buttons", title: label("status"), buttons: filters.map(({ key, label: filter }) => ({
                label: label(filter) + (key === view.filter ? " ✓" : ""),
                onPress: () => go({ ...view, filter: key, page: 0 })
            })) },
            ...(catalogueSearch ? [{
                type: "input", label: label("searchModules"), initial: query, maxLength: maxSearchLength,
                onSubmit(text) {
                    if (!current() || typeof text !== "string" || text.length > maxSearchLength || unsafeSearch.test(text)) return;
                    go({ ...view, query: searchKey(text) ? text.trim() : "", page: 0 });
                }
            }] : []),
            ...(query ? [{ type: "buttons", buttons: [{
                label: label("clearSearch"), onPress: () => go({ ...view, query: "", page: 0 })
            }] }] : [])
        ] : toolsOnly ? [{
            type: "buttons", buttons: [{ label: label("backToBackpack"), onPress: () => go() }]
        }] : readModuleState ? [{
            type: "buttons",
            buttons: [{ label: label("catalogue"), onPress: () => go({ filter: "all", order: "name" }) }]
        }] : [];
        const pages = lastPage > 0 ? [
            { type: "text", text: `${label("page")} ${currentPage + 1} / ${lastPage + 1}` },
            { type: "buttons", buttons: [
                ...(currentPage > 0 ? [{ label: label("previousPage"), onPress: () => go({ ...view, page: currentPage - 1 }) }] : []),
                ...(currentPage < lastPage ? [{ label: label("nextPage"), onPress: () => go({ ...view, page: currentPage + 1 }) }] : [])
            ] }
        ] : [];
        mount({
            title: catalogue ? label("catalogue") : toolsOnly ? label("backpackTools") : "Midnightcord Backpack",
            sections: [
                ...(packedButtons.length ? [{ type: "buttons", title: label("packed"), buttons: packedButtons }] : []),
                ...navigation, ...(sections.length || packedButtons.length ? sections : [{
                    type: "text", text: label(catalogue ? (query ? "emptySearch" : "emptyFilter") : "emptyBackpack")
                }]), ...pages
            ]
        });
    }

    const stopWatching = stealth?.onVisibilityChange(hidden => { if (hidden && !settingsPage) closePage(); });
    host.onAccountSwitch?.(() => closePage());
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
            else open(context, undefined, false, true);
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
