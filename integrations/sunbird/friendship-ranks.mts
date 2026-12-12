/*
 * Midnightcord port of FriendshipRanks by Samwich and lucabeyer.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { formatFriendshipDate, readFriendshipDate, type FriendshipDateStore } from "./friendship-date.mts";

type Scope = { account: string; channel: string | null; guild: string | null; };
type Selection = Scope & { user: string; };
type Context = { target: string; id: string; userId?: string; currentUserId?: string | null; };
type Section = { type: "text"; title?: string; text: string; };
type Page = { revoke(): void; };

interface Host {
    settings: { define(schema: {
        friendshipRanksEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly friendshipRanksEnabled: boolean; }; };
    stores?: FriendshipDateStore;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
}

const title = "Rang d’amitié";
const dayMs = 86_400_000;
// Highest first. Classic floors the number of days before applying these thresholds.
const ranks = [
    { days: 1826.25, title: "Besties", text: "Cinq ans d’amitié." },
    { days: 730, title: "Royal", text: "Deux ans d’amitié." },
    { days: 365, title: "Star", text: "Un an d’amitié." },
    { days: 182.5, title: "Fighter", text: "Six mois d’amitié." },
    { days: 90, title: "Burning", text: "Trois mois d’amitié." },
    { days: 30, title: "Blooming", text: "Un mois d’amitié." },
    { days: 0, title: "Sprout", text: "Votre amitié débute." }
] as const;

function sameScope(before: Scope, after: Scope | undefined) {
    return before.account === after?.account && before.channel === after.channel && before.guild === after.guild;
}

export function registerFriendshipRanks(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof stores?.sql !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    let active = true;
    let observedAccount: string | null | undefined;
    let offered: Selection | undefined;
    let pending: Selection | undefined;
    let page: Page | undefined;
    const settings = host.settings.define({
        friendshipRanksEnabled: { type: "switch", title: "Rangs d’amitié dans le menu utilisateur", default: defaults.enabled === true, onChange: invalidate }
    });

    function foreground(): Scope | undefined {
        if (!active || settings.friendshipRanksEnabled !== true) return;
        try {
            const { currentUserId: account, channelId: channel, guildId: guild } = where();
            if (isSnowflake(account) && (observedAccount === undefined || observedAccount === account)
                && (channel == null || isSnowflake(channel)) && (guild == null || isSnowflake(guild))) {
                return { account, channel: channel ?? null, guild: guild ?? null };
            }
        } catch { }
    }

    function selectionFromMenu(context: Context): Selection | undefined {
        const scope = foreground();
        const { target, id: user, currentUserId, userId } = context;
        if (scope && target === "user" && isSnowflake(user) && user !== scope.account
            && (userId === undefined || userId === user) && (currentUserId == null || currentUserId === scope.account)) return { ...scope, user };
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
        const current = () => pending === selection && sameScope(selection, foreground());
        let next: Page | undefined;
        try {
            const date = await readFriendshipDate(store, selection.account, selection.user, now);
            if (!current()) return;
            const days = date ? Math.floor((date.observedAt - date.ms) / dayMs) : -1;
            const rank = ranks.find(rank => days >= rank.days);
            if (!date || !rank) return notice("Aucun rang d’amitié disponible pour ce profil.");
            next = open({
                title, sections: [
                    { type: "text", title: rank.title, text: rank.text },
                    { type: "text", text: formatFriendshipDate(date) }
                ],
                onClose() { if (next && page === next) page = undefined; }
            });
            if (current()) page = next;
            else next.revoke();
        } catch {
            if (current()) notice("Impossible de vérifier le rang d’amitié dans le cache de Discord.");
        } finally {
            if (pending === selection) pending = undefined;
        }
    }

    const removeAction = ui.addMenuAction({
        target: "user", label: title,
        visible(context) {
            offered = selectionFromMenu(context);
            return offered !== undefined;
        },
        onPress(context) {
            const shown = offered;
            const clicked = selectionFromMenu(context);
            if (!shown || shown.user !== clicked?.user || !sameScope(shown, clicked) || pending) return;
            invalidate();
            pending = shown;
            void lookup(stores, shown);
        }
    });
    host.onAccountSwitch(account => { observedAccount = account; invalidate(); });
    host.onUnload(() => {
        active = false;
        invalidate();
        try { removeAction(); } catch { }
    });
    return { title: "FriendshipRanks", description: "Indique le rang d’amitié établi à partir de la date enregistrée par Discord." };
}