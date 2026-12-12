/*
 * Midnightcord port of FriendsSince by Elvyra and Antti.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { formatFriendshipDate, readFriendshipDate, type FriendshipDateStore } from "./friendship-date.mts";

type MenuContext = {
    target: string;
    id: string;
    userId?: string;
    currentUserId?: string | null;
};
type Selection = { account: string; user: string; };
type Section = { type: "text"; text: string; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: {
        friendsSinceEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly friendsSinceEnabled: boolean; }; };
    stores?: FriendshipDateStore;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): { currentUserId?: string | null; };
        addMenuAction?(options: {
            target: "user";
            label: string;
            visible(context: MenuContext): boolean;
            onPress(context: MenuContext): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
}

const title = "Date d’amitié";
const noDate = "Aucune date d’amitié disponible pour ce profil.";
const unavailable = "Impossible de vérifier la date d’amitié dans le cache de Discord.";
export function registerFriendsSince(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function"
        || typeof ui.addMenuAction !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof stores?.sql !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const addAction = ui.addMenuAction.bind(ui);
    const getPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    let active = true;
    let lastAccount: string | null | undefined;
    let offered: Selection | undefined;
    let pending: Selection | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        friendsSinceEnabled: { type: "switch", title: "Date d’amitié dans le menu utilisateur", default: defaults.enabled === true, onChange: invalidate }
    });

    function foreground() {
        if (!active || settings.friendsSinceEnabled !== true) return;
        try {
            const account = getPlace().currentUserId;
            if (isSnowflake(account) && (lastAccount === undefined || lastAccount === account)) return account;
        } catch { }
    }

    function selected(context: MenuContext) {
        const account = foreground();
        const { target, id: user, currentUserId, userId } = context;
        if (account && target === "user" && isSnowflake(user) && user !== account
            && (userId === undefined || userId === user) && (currentUserId == null || currentUserId === account)) return { account, user };
    }

    function invalidate() {
        offered = undefined;
        pending = undefined;
        const previous = page;
        page = undefined;
        try { previous?.revoke(); } catch { }
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    async function lookup(store: FriendshipDateStore, selection: Selection) {
        const current = () => pending === selection && foreground() === selection.account;
        let pane: Page | undefined;
        try {
            const date = await readFriendshipDate(store, selection.account, selection.user, now);
            if (!current()) return;
            if (!date) return notice(noDate);
            pane = open({
                title, sections: [{ type: "text", text: formatFriendshipDate(date) }],
                onClose() { if (pane && page === pane) page = undefined; }
            });
            if (current()) page = pane;
            else pane.revoke();
        } catch {
            if (current()) notice(unavailable);
        } finally {
            if (pending === selection) pending = undefined;
        }
    }

    const removeAction = addAction({
        target: "user", label: title,
        visible(context) {
            offered = selected(context);
            return offered !== undefined;
        },
        onPress(context) {
            const fromMenu = offered;
            const fromClick = selected(context);
            if (!fromMenu || !fromClick || fromMenu.account !== fromClick.account || fromMenu.user !== fromClick.user || pending) return;
            invalidate();
            pending = fromMenu;
            void lookup(stores, fromMenu);
        }
    });
    host.onAccountSwitch(account => { lastAccount = account; invalidate(); });
    host.onUnload(() => {
        active = false;
        invalidate();
        try { removeAction(); } catch { }
    });
    return { title: "FriendsSince", description: "Affiche la date d’amitié enregistrée par Discord depuis le menu de la personne." };
}