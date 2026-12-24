/*
 * Midnightcord port of FastPing.
 * Copyright (c) 2026 contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Button = { label: string; onPress(): void; };
type PageSection =
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "code"; text: string; monospace: boolean; }
    | { type: "buttons"; buttons: Button[]; };
type Place = { currentUserId?: string | null; channelId?: string | null; };
type Scope = { accountId: string; channelId: string; };
type Page = { revoke(): void; };
type View = { page?: Page; };
type Popover = { sections: (
    | { type: "field"; title: string; value: string; onInput(text: string): void; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "text"; text: string; }
)[]; };
type Panel = { update(content: Popover): boolean; close(): void; };

interface Host {
    settings: { define(schema: {
        fastPingEnabled: Switch;
        fastPingTrailingSpace: Switch;
        fastPingOpen: { type: "button"; title: string; onPress(): void; };
    }): {
        readonly fastPingEnabled: boolean;
        readonly fastPingTrailingSpace: boolean;
    }; };
    ui?: {
        currentPlace?(): Place;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        supportsComposerPanelAnchor?: true;
        showFloatingPanel?(options: Popover & { anchor: "composer"; width: number; maxHeight: number; onClose(): void; }): Panel;
        openRevocablePage?(options: { title: string; sections: PageSection[]; onClose(): void; }): Page;
        insertComposerForForeground?(options: Scope & { text: string; }): Promise<boolean>;
        addComposerButton?(options: {
            label: string; icon: string; backpackId: string; backpackLabel: string; onPress(context?: Place): void;
        }): () => void;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId?: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const openLabel = "Insérer une mention depuis un identifiant";
const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

export function registerFastPing(host: Host, preferences: { enabled?: boolean; trailingSpace?: boolean; } = {}) {
    const { ui } = host;
    if (ui?.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.insertComposerForForeground !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const insert = ui.insertComposerForForeground.bind(ui);
    const copy = ui.copy?.bind(ui);
    let active = true;
    let account: string | null | undefined;
    let view: View | undefined;
    let generation = 0;
    let removeButton: (() => void) | undefined;
    const settings = host.settings.define({
        fastPingEnabled: {
            type: "switch", title: "Activer FastPing", default: preferences.enabled === true,
            onChange() { invalidate(); refresh(); }
        },
        fastPingTrailingSpace: {
            type: "switch", title: "Ajouter un espace après la mention", default: preferences.trailingSpace !== false,
            onChange: invalidate
        },
        fastPingOpen: { type: "button", title: openLabel, onPress: openInput }
    });

    function notice(text: string) { try { ui?.toast?.(text); } catch { } }
    function enabled() { return active && settings.fastPingEnabled === true; }

    function foreground(context?: Place): Scope | undefined {
        if (!enabled()) return;
        try {
            const { currentUserId, channelId } = place();
            if (isSnowflake(currentUserId) && isSnowflake(channelId) && (account === undefined || account === currentUserId)
                && (context?.currentUserId == null || context.currentUserId === currentUserId)
                && (context?.channelId == null || context.channelId === channelId)) return { accountId: currentUserId, channelId };
        } catch { }
    }

    function sameScope(scope: Scope) {
        const selected = foreground();
        return selected?.accountId === scope.accountId && selected.channelId === scope.channelId;
    }

    function invalidate() {
        generation++;
        const old = view;
        view = undefined;
        try { old?.page?.revoke(); } catch { }
    }

    function show(scope: Scope, title: string, sections: (current: () => boolean) => PageSection[]) {
        invalidate();
        if (!sameScope(scope)) return;
        const next: View = view = {};
        function current() {
            if (view !== next) return false;
            if (sameScope(scope)) return true;
            invalidate();
            return false;
        }
        try {
            const page = open({
                title, sections: sections(current),
                onClose() {
                    if (view === next) {
                        view = undefined;
                        generation++;
                    }
                }
            });
            if (current()) next.page = page;
            else page.revoke();
        } catch {
            if (current()) {
                invalidate();
                notice("Impossible d’ouvrir FastPing.");
            }
        }
    }

    function openInput(context?: Place) {
        if (!active) return;
        if (!enabled()) return notice("Active FastPing dans les réglages Midnightcord.");
        const scope = foreground(context);
        if (!scope) return notice("Ouvre un salon Discord avant d’insérer une mention.");
        showInput(scope, "");
    }

    function openPopover(context?: Place) {
        const selected = foreground(context);
        if (!selected || !ui?.supportsComposerPanelAnchor || !ui.showFloatingPanel) return openInput(context);
        const scope = selected;
        invalidate();
        const ticket: View = view = {};
        let panel: Panel;
        let revision = 0;
        function current() {
            if (view !== ticket) return false;
            if (sameScope(scope)) return true;
            invalidate();
            return false;
        }
        function content(value: string): Popover {
            const latest = ++revision;
            const id = value.length <= 24 ? value.replace(/^ +| +$/g, "") : "";
            const sections: Popover["sections"] = [{
                type: "field", title: "Identifiant Discord", value, onInput(text) {
                    if (!current() || typeof text !== "string") return;
                    try {
                        if (panel.update(content(text.length <= 24 ? text : ""))) return;
                    } catch { }
                    invalidate();
                }
            }];
            if (isSnowflake(id)) {
                sections.push({ type: "buttons", buttons: [{ label: "Ping " + id, onPress() {
                    if (!current() || latest !== revision) return;
                    void insertMention(scope, id, mentionText(id));
                } }] });
            } else if (value) sections.push({ type: "text", text: "Entre uniquement les chiffres de l’identifiant." });
            return { sections };
        }
        try {
            panel = ui.showFloatingPanel({
                ...content(""), anchor: "composer", width: 340, maxHeight: 176,
                onClose() { if (view === ticket) invalidate(); }
            });
            if (current()) ticket.page = { revoke: () => panel.close() };
            else panel.close();
        } catch {
            // Backpack and older desktop builds may not supply a live composer anchor.
            if (current()) showInput(scope, "");
        }
    }

    function showInput(scope: Scope, initial: string) {
        show(scope, openLabel, current => [{
            type: "input", label: "Identifiant Discord de l’utilisateur", initial, maxLength: 24,
            onSubmit(raw) {
                if (!current()) return;
                const id = typeof raw === "string" && raw.length <= 24 ? raw.replace(/^ +| +$/g, "") : undefined;
                if (!isSnowflake(id)) return notice("Entre un identifiant Discord valide, composé uniquement de chiffres.");
                showPreview(scope, id);
            }
        }]);
    }

    function mentionText(userId: string) {
        return "<@" + userId + ">" + (settings.fastPingTrailingSpace === true ? " " : "");
    }

    function showPreview(scope: Scope, userId: string) {
        const mention = mentionText(userId);
        show(scope, "Mention Discord", current => [
            { type: "code", text: mention, monospace: true },
            { type: "buttons", buttons: [
                { label: "Insérer dans le brouillon", onPress() { if (current()) void insertMention(scope, userId, mention); } },
                ...(copy ? [{ label: "Copier la mention", onPress() {
                    if (!current()) return;
                    try { copy(mention); notice("Mention copiée."); } catch { notice("Impossible de copier la mention."); }
                } }] : []),
                { label: "Modifier l’identifiant", onPress() { if (current()) showInput(scope, userId); } }
            ] }
        ]);
    }

    async function insertMention(scope: Scope, userId: string, text: string) {
        invalidate();
        const started = generation;
        if (!sameScope(scope)) return;
        let inserted = false;
        try { inserted = await insert({ ...scope, text }); } catch { }
        if (!inserted && started === generation && sameScope(scope)) {
            notice(copy ? "Le brouillon n’est pas accessible. Tu peux copier la mention puis la coller dans le salon."
                : "Le brouillon n’est pas accessible. Place le curseur dans le composeur et réessaie.");
            showPreview(scope, userId);
        }
    }

    function refresh() {
        if (enabled()) {
            try {
                if (!removeButton) removeButton = ui?.addComposerButton?.({
                    label: openLabel, icon, backpackId: "FastPing", backpackLabel: "FastPing", onPress: openPopover
                });
            } catch { }
            return;
        }
        const old = removeButton;
        removeButton = undefined;
        try { old?.(); } catch { }
    }

    host.onAccountSwitch(next => { account = next ?? null; invalidate(); });
    host.onUnload(() => { active = false; invalidate(); refresh(); });
    return {
        title: "FastPing",
        description: "Transforme un identifiant Discord en mention à insérer dans le brouillon actif.",
        buttons: [{ label: openLabel, onPress: openInput }],
        refresh
    };
}
