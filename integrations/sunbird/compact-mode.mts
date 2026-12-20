/*
 * Midnightcord port of the CompactMode plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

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

type ComposerButtonOptions = ButtonOptions & { backpackId?: string; backpackLabel?: string; };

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
type PageButton = { label: string; icon?: string; packed?: true; backpackHome?: true; onPress(): void; };
type Section = { type: "buttons"; buttons: PageButton[]; } | { type: "text"; text: string; };
type Page = { revoke(): void; };
type Place = { currentUserId?: unknown; channelId?: unknown; };
type LayoutSetting = {
    type: "select";
    title: string;
    default: Layout;
    options: readonly { label: string; value: Layout; }[];
    onChange(): void;
};

interface Host<UI> {
    ui: UI;
    settings: {
        define(schema: {
            compactModeLayout: LayoutSetting;
            compactModeManageComposerButtons?: { type: "button"; title: string; onPress(): void; };
        }): { compactModeLayout: Layout; };
    };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    onAccountSwitch?(handler: (accountId?: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

interface Entry {
    add: AddButton;
    options: ButtonOptions;
    packing?: { id: string; label: string; };
    mounted?: { remove: ButtonRemover; };
}

type Management = { account: string; page?: Page; onClose?(): void; };

const buttonMethods = new Set<PropertyKey>(["addComposerButton", "addHeaderButton", "addAccountButton"]);
const manageTitle = "Ranger les boutons du composeur";
const storagePrefix = "midnightcord.backpack-buttons.v1:";
const maxPackedButtons = 32;

function isBackpackId(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z][A-Za-z\d_.-]{0,62}(?![\s\S])/.test(value);
}

interface NativeUi {
    addComposerButton?(options: ComposerButtonOptions): ButtonRemover;
    choose?(options: { title: string; options: string[]; }): Promise<number>;
    currentPlace?(): Place;
    supportsRevocablePageOnClose?: boolean;
    openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
    toast?(message: string): void;
}

export function registerCompactMode<UI extends NativeUi>(host: Host<UI>) {
    const rawUi = host.ui;
    if (typeof rawUi.addComposerButton !== "function" || typeof rawUi.choose !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const choose = rawUi.choose.bind(rawUi);
    const storage = host.storage;
    const getPlace = rawUi.currentPlace?.bind(rawUi);
    const open = rawUi.openRevocablePage?.bind(rawUi);
    const canPack = rawUi.supportsRevocablePageOnClose === true && typeof open === "function"
        && typeof getPlace === "function" && typeof storage?.get === "function" && typeof storage.set === "function";
    const entries = new Set<Entry>();
    const packListeners = new Set<(count: number) => void>();
    let active = true;
    let layout: Layout = "expanded";
    let notedAccount: string | null | undefined;
    let packed = new Set<string>();
    let packedCount = 0;
    let management: Management | undefined;
    let context: UiContext | undefined;
    let refreshPage: (() => void) | undefined;
    let pageGeneration = 0;
    let queuedRefresh: number | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        compactModeLayout: {
            type: "select", title: "Disposition des boutons Midnightcord", default: "expanded",
            options: [{ label: "Boutons séparés", value: "expanded" }, { label: "Dans Backpack", value: "compact" }],
            onChange: refresh
        },
        ...(canPack && { compactModeManageComposerButtons: { type: "button", title: manageTitle, onPress: () => openManagement() } })
    });

    function foreground() {
        if (!active || !canPack) return;
        try {
            const place = getPlace?.();
            const account = place?.currentUserId;
            if (isSnowflake(account) && (notedAccount === undefined || account === notedAccount)) {
                return { account, channel: isSnowflake(place?.channelId) ? place.channelId : null };
            }
        } catch { }
    }

    function readPacked(account: string) {
        try {
            const value = storage?.get(storagePrefix + account);
            if (value == null) return new Set<string>();
            if (Array.isArray(value) && value.length <= maxPackedButtons && value.every(isBackpackId)) {
                const ids = new Set<string>(value);
                if (ids.size === value.length) return ids;
            }
        } catch { }
    }

    function isPacked(entry: Entry) { return entry.packing !== undefined && packed.has(entry.packing.id); }
    function isGrouped(entry: Entry) { return layout === "compact" || isPacked(entry); }

    function composerContext(value: UiContext | undefined): UiContext | undefined {
        if (!canPack) return value;
        const place = foreground();
        if (!place?.channel || typeof value?.reply !== "function"
            || (value.currentUserId != null && value.currentUserId !== place.account)
            || (value.channelId != null && value.channelId !== place.channel)) return;
        return { ...value, channelId: place.channel, currentUserId: place.account };
    }

    function notifyCount() {
        const count = active ? [...entries].filter(isPacked).length : 0;
        if (count === packedCount) return;
        packedCount = count;
        for (const listener of packListeners) {
            try { listener(count); } catch { }
        }
    }

    function notice(message: string) { try { rawUi.toast?.(message); } catch { } }
    function release(page: Page | undefined) { try { page?.revoke(); } catch { } }

    function refreshPackedButtons() {
        const before = context;
        const generation = pageGeneration;
        if (!before || !refreshPage || queuedRefresh === generation || !activeContext(before, generation)) return;
        queuedRefresh = generation;
        void Promise.resolve().then(() => {
            if (queuedRefresh === generation) queuedRefresh = undefined;
            if (activeContext(before, generation)) refreshPage?.();
        }).catch(() => undefined);
    }

    function mount(entry: Entry) {
        if (entry.mounted) return;
        // A callback queued on an older native button must stop when that button is removed.
        const mounted = { remove: entry.add({
            ...entry.options,
            onPress(current) {
                if (!active || !entries.has(entry) || entry.mounted !== mounted) return;
                if (!entry.packing) return entry.options.onPress(current);
                const verified = composerContext(current);
                if (verified) entry.options.onPress(verified);
            }
        }) };
        entry.mounted = mounted;
    }

    function unmount(entry: Entry) {
        const mounted = entry.mounted;
        entry.mounted = undefined;
        mounted?.remove?.();
    }

    function refresh() {
        if (!active) return;
        const nextLayout = settings.compactModeLayout === "compact" ? "compact" : "expanded";
        if (layout !== nextLayout) pending = undefined;
        layout = nextLayout;
        const place = foreground();
        packed = (place && readPacked(place.account)) ?? new Set();
        for (const entry of entries) {
            try {
                if (isGrouped(entry)) unmount(entry);
                else mount(entry);
            } catch { }
        }
        notifyCount();
    }

    function addEntry(add: AddButton, where: PropertyKey, { backpackId, backpackLabel, ...options }: ComposerButtonOptions) {
        const packing = canPack && where === "addComposerButton" && isBackpackId(backpackId)
            && ![...entries].some(entry => entry.packing?.id === backpackId)
            ? { id: backpackId, label: (typeof backpackLabel === "string" && backpackLabel.trim()) || options.label } : undefined;
        const entry: Entry = { add, options, packing };
        if (active) {
            entries.add(entry);
            if (!isGrouped(entry)) {
                try { mount(entry); }
                catch (error) {
                    entries.delete(entry);
                    throw error;
                }
            }
            notifyCount();
            if (isPacked(entry)) refreshPackedButtons();
        }

        return Object.assign(() => {
            if (!entries.delete(entry)) return;
            try { unmount(entry); }
            finally {
                notifyCount();
                if (isPacked(entry)) refreshPackedButtons();
            }
        }, {
            update(patch: ButtonPatch) {
                if (!entries.has(entry)) return;
                const { label, icon } = entry.options;
                if (patch.icon !== undefined) entry.options.icon = patch.icon;
                if (patch.label !== undefined) entry.options.label = patch.label;
                if (patch.tint === null) delete entry.options.tint;
                else if (patch.tint !== undefined) entry.options.tint = patch.tint;
                entry.mounted?.remove?.update?.(patch);
                if (isPacked(entry) && (label !== entry.options.label || icon !== entry.options.icon)) refreshPackedButtons();
            }
        });
    }

    // The facade is used only when registering Midnightcord modules. Backpack uses the original SDK UI.
    const ui = new Proxy(Object.create(null) as UI, {
        get(_target, key) {
            const value = Reflect.get(rawUi, key, rawUi);
            if (typeof value !== "function") return value;
            const bound = value.bind(rawUi);
            if (buttonMethods.has(key)) return (options: ComposerButtonOptions) => addEntry(bound, key, options);
            return bound;
        }
    });

    function invalidateContext() {
        context = undefined;
        refreshPage = undefined;
        pageGeneration++;
        pending = undefined;
        if (management?.onClose) closeManagement();
    }

    function closeManagement() {
        const previous = management;
        management = undefined;
        release(previous?.page);
    }

    host.onAccountSwitch(accountId => {
        notedAccount = accountId === undefined ? undefined : isSnowflake(accountId) ? accountId : null;
        invalidateContext();
        closeManagement();
        refresh();
    });
    host.onUnload(() => {
        active = false;
        invalidateContext();
        closeManagement();
        for (const entry of entries) {
            try { unmount(entry); } catch { }
        }
        entries.clear();
        notifyCount();
        packListeners.clear();
    });

    function activeContext(pageContext: UiContext, generation: number) {
        if (!active || pageGeneration !== generation) return false;
        if (!canPack) return true;
        const place = foreground();
        return place !== undefined && place.account === pageContext.currentUserId
            && place.channel !== null && place.channel === pageContext.channelId;
    }

    async function openActions(pageContext: UiContext, generation: number) {
        if (layout !== "compact" || pending || !activeContext(pageContext, generation)) return;
        const actions = [...entries].filter(entry => !entry.mounted && !isPacked(entry));
        if (!actions.length) return;
        const ticket = {};
        pending = ticket;
        try {
            const choice = await choose({ title: "Actions Midnightcord", options: actions.map(entry => entry.options.label) });
            const entry = actions[choice];
            if (pending === ticket && layout === "compact" && activeContext(pageContext, generation)
                && entry && entries.has(entry) && !entry.mounted && !isPacked(entry)) await entry.options.onPress(pageContext);
        } finally {
            if (pending === ticket) pending = undefined;
        }
    }

    function showManagement(selected: Management) {
        if (management !== selected || foreground()?.account !== selected.account || !open) return;
        const ids = readPacked(selected.account);
        const old = selected.page;
        selected.page = undefined;
        release(old);
        let panel: Page | undefined;
        const buttons = [];
        for (const entry of entries) {
            if (!entry.packing || !ids) continue;
            const { id, label } = entry.packing;
            const wasPacked = ids.has(id);
            buttons.push({
                label: wasPacked ? `Remettre dans le composeur : ${label}` : `Ranger dans Backpack : ${label}`,
                onPress() {
                    if (!panel || management !== selected || selected.page !== panel || !entries.has(entry)
                        || foreground()?.account !== selected.account) return;
                    const latest = readPacked(selected.account);
                    if (!latest || latest.has(id) !== wasPacked) { showManagement(selected); return; }
                    if (wasPacked) latest.delete(id);
                    else if (latest.size < maxPackedButtons) latest.add(id);
                    else return notice("Backpack a atteint sa limite de boutons rangés.");
                    try { storage?.set(storagePrefix + selected.account, [...latest]); }
                    catch { return notice("Impossible d’enregistrer le rangement de Backpack."); }
                    refresh();
                    showManagement(selected);
                }
            });
        }
        const sections: Section[] = [];
        if (layout === "compact") sections.push({
            type: "text", text: "Tes choix individuels s’appliquent aussi lorsque les boutons sont affichés séparément."
        });
        if (!ids) sections.push({ type: "text", text: "Impossible de lire le rangement de Backpack pour ce compte." });
        else if (!buttons.length) sections.push({ type: "text", text: "Aucun bouton du composeur Midnightcord à ranger." });
        else for (const button of buttons) sections.push({ type: "buttons", buttons: [button] });
        try {
            panel = selected.page = open({ title: manageTitle, sections, onClose() {
                if (!panel || management !== selected || selected.page !== panel) return;
                management = undefined;
                if (foreground()?.account === selected.account) selected.onClose?.();
            } });
        } catch {
            closeManagement();
            notice("Impossible d’afficher le rangement de Backpack.");
        }
    }

    function openManagement(onClose?: () => void) {
        if (!active) return;
        const place = foreground();
        if (!place) return notice("Le compte Discord actif n’est pas disponible.");
        closeManagement();
        const selected = management = { account: place.account, onClose };
        showManagement(selected);
    }

    return {
        ui,
        refresh,
        invalidateContext,
        packedShortcuts: canPack,
        subscribePackedCount(listener: (count: number) => void) {
            if (!active) return () => { };
            packListeners.add(listener);
            try { listener(packedCount); } catch { }
            return () => { packListeners.delete(listener); };
        },
        module: {
            title: "Mode compact",
            description: "Regroupe les boutons Midnightcord dans Backpack.",
            observeAccount(current?: UiContext, reopen?: () => void) {
                invalidateContext();
                if (canPack) refresh();
                context = composerContext(current);
                refreshPage = reopen;
            },
            get buttons() {
                const pageContext = context;
                const generation = pageGeneration;
                const buttons: PageButton[] = [{
                    label: layout === "compact" ? "Afficher les boutons séparément" : "Regrouper les boutons",
                    onPress() {
                        if (!active || pageGeneration !== generation) return;
                        settings.compactModeLayout = layout === "compact" ? "expanded" : "compact";
                        refresh();
                        refreshPage?.();
                    }
                }];
                if (canPack) buttons.push({
                    label: manageTitle,
                    backpackHome: true,
                    onPress() {
                        if (!pageContext || !activeContext(pageContext, generation)) return;
                        openManagement(() => {
                            if (activeContext(pageContext, generation)) refreshPage?.();
                        });
                    }
                });
                if (canPack && pageContext) {
                    const registered = [...entries];
                    for (const id of packed) {
                        const entry = registered.find(item => item.packing?.id === id);
                        if (!entry) continue;
                        const { label, icon } = entry.options;
                        buttons.push({
                            label, packed: true, ...(typeof icon === "string" && icon.startsWith("res://") && { icon }),
                            async onPress() {
                                if (!activeContext(pageContext, generation) || !entries.has(entry) || !isPacked(entry) || entry.mounted
                                    || entry.options.label !== label || entry.options.icon !== icon) return;
                                try { await entry.options.onPress(pageContext); } catch { }
                            }
                        });
                    }
                }
                if (layout === "compact" && pageContext && [...entries].some(entry => !entry.mounted && !isPacked(entry))) {
                    buttons.push({
                        label: "Ouvrir les actions regroupées",
                        backpackHome: true,
                        onPress: () => { void openActions(pageContext, generation).catch(() => undefined); }
                    });
                }
                return buttons;
            }
        }
    };
}
