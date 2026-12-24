/*
 * Midnightcord port of the CommandPalette launcher.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { resolveSunbirdCommandAccount } from "./command-account.mts";

type Button = { label: string; onPress(): void; };
type Section = { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "text"; text: string; };
type Page = { revoke(): void; };
type Action = { label: string; keywords: string; run(): unknown; };
type SettingsButton = { type?: string; title?: string; onPress?: () => unknown; inToolbox?(): boolean; };

interface Host {
    settings: { define(schema: {
        commandPaletteOpen: { type: "button"; title: string; onPress(): void; };
        commandPaletteShortcut?: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly commandPaletteShortcut?: boolean; }; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; };
        supportsRevocablePageInput?: boolean;
        supportsRevocablePageOnClose?: boolean;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        addShortcut?(options: { key: string; ctrl: true; shift: true; run(): void; }): () => void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Palette de commandes";
const openLabel = "Ouvrir la palette de commandes";
const maxQueryLength = 64;
const actionSettings = [
    ["commandPaletteCalculatorOpen", "calculatrice calcul equation math"],
    ["midnightcordPlugins", "parametres reglages options modules extensions plugins"],
    ["serverSearchOpen", "ouvrir aller serveur recherche navigation"],
    ["spotifyActivityToggleManage", "spotify ecoute visibilite activite statut"],
    ["midnightcordCloud", "sauvegarde synchroniser cloud compte"],
    ["midnightcordGifTeams", "partage favoris gifs dossier equipe"],
    ["themeLibraryInstalled", "apparence themes installes"],
    ["themeLibraryOnline", "apparence themes disponibles catalogue"],
    ["quickCssEditor", "apparence feuille style quickcss css editer modifier"],
    ["quickCssImport", "apparence feuille style quickcss css import"],
    ["moreCommandsOpen", "morse des compte a rebours outils"]
] as const;

export function commandPaletteActions(settings: Record<string, SettingsButton | undefined>, showPlugins = true): Action[] {
    return actionSettings.flatMap(([key, keywords]) => {
        if (key === "midnightcordPlugins" && !showPlugins) return [];
        const button = settings[key];
        if (button?.type !== "button" || typeof button.title !== "string" || typeof button.onPress !== "function") return [];
        if (button.inToolbox && !button.inToolbox()) return [];
        const { title: label, onPress: run } = button;
        return [{ label, keywords, run }];
    });
}

function normalized(text: string) {
    return text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().trim().replace(/\s+/gu, " ");
}

function findActions(actions: readonly Action[], input: string) {
    const query = normalized(input);
    if (!query) return actions;
    const tokens = query.split(" ");
    return actions.flatMap(action => {
        const label = normalized(action.label);
        const words = label + " " + action.keywords;
        if (!tokens.every(token => words.includes(token))) return [];
        const score = label === query ? 3 : label.startsWith(query) ? 2 : label.includes(query) ? 1 : 0;
        return [{ action, score }];
    }).sort((left, right) => right.score - left.score).map(({ action }) => action);
}

export function registerCommandPalette(host: Host, isEnabled: () => boolean, available: () => readonly Action[],
    mayOpen: () => boolean = () => true) {
    const { ui } = host;
    if (ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const addShortcut = ui.addShortcut?.bind(ui);
    let active = true;
    let knownAccount: string | null | undefined;
    let view: { page?: Page; } | undefined;
    let removeShortcut: (() => void) | undefined;

    function notify(text: string) { try { ui.toast?.(text); } catch { } }

    function foreground() {
        if (!active || !isEnabled() || !mayOpen()) return;
        const account = resolveSunbirdCommandAccount(ui, {});
        if (account && (knownAccount === undefined || knownAccount === account)) return account;
    }

    function close() {
        const previous = view;
        view = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function invoke(account: string, action: Action) {
        const failed = () => { if (foreground() === account) notify("Impossible d’ouvrir cette action."); };
        try { void Promise.resolve(action.run()).catch(failed); }
        catch { failed(); }
    }

    function present(account: string, query: string) {
        if (foreground() !== account) return close();
        close();
        const ticket: NonNullable<typeof view> = {};
        view = ticket;
        function current() {
            if (view !== ticket) return false;
            if (foreground() === account) return true;
            close();
            return false;
        }
        const actions = findActions(available(), query);
        const sections: Section[] = [
            {
                type: "input", label: "Rechercher une action", initial: query, maxLength: maxQueryLength,
                onSubmit(input) {
                    if (!current()) return;
                    if (typeof input !== "string" || input.length > maxQueryLength
                        || /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(input)) return;
                    present(account, input.trim());
                }
            },
            actions.length ? {
                type: "buttons",
                buttons: actions.map(action => ({
                    label: action.label,
                    onPress() {
                        if (!current()) return;
                        close();
                        if (foreground() === account) invoke(account, action);
                    }
                }))
            } : { type: "text", text: "Aucune action correspondante." }
        ];
        try {
            const page = open({
                title, sections,
                onClose() { if (view === ticket) close(); }
            });
            if (current()) ticket.page = page;
            else page.revoke();
        } catch {
            if (!current()) return;
            close();
            notify("Impossible d’ouvrir la palette de commandes.");
        }
    }

    function launch() {
        const account = foreground();
        if (account) present(account, "");
        else if (active && !isEnabled()) notify("Active la palette dans les réglages Midnightcord.");
    }

    function toggle() {
        if (settings.commandPaletteShortcut !== true || !foreground()) return;
        if (view) close();
        else launch();
    }

    function refresh() {
        const enabled = active && isEnabled() && mayOpen();
        if (!enabled) close();
        if (!enabled || settings.commandPaletteShortcut !== true) {
            const remove = removeShortcut;
            removeShortcut = undefined;
            try { remove?.(); } catch { }
        } else if (addShortcut && !removeShortcut) {
            try { removeShortcut = addShortcut({ key: "p", ctrl: true, shift: true, run: toggle }); } catch { }
        }
    }

    const settings = host.settings.define({
        commandPaletteOpen: { type: "button", title: openLabel, onPress: launch },
        ...(addShortcut && { commandPaletteShortcut: {
            type: "switch" as const, title: "Raccourci Ctrl+Maj+P de la palette", default: true, onChange: refresh
        } })
    });
    host.onAccountSwitch(account => { knownAccount = account; close(); });
    host.onUnload(() => { active = false; refresh(); });
    return { label: openLabel, onPress: launch, refresh };
}
