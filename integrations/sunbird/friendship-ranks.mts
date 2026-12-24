/*
 * Midnightcord port of FriendshipRanks by Samwich and lucabeyer.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { formatFriendshipDate, maxFriendBadgeBatch, readFriendBadgeDates, readFriendshipDate, type FriendshipDateStore } from "./friendship-date.mts";

type Scope = { account: string; channel: string | null; guild: string | null; };
type Selection = Scope & { user: string; };
type Context = { target: string; id: string; userId?: string; currentUserId?: string | null; };
type Section = { type: "text"; title?: string; text: string; };
type Input = { type: "input"; label: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Decoration = { (): void; update?(userId?: string): void; };
type Badge = { text: string; icons: { svg: string; color: number; }[]; };
type Surface = "chat" | "rank";
type BadgeEntry = { user: string; friend?: boolean; rank?: string; };
type BadgeScope = { account: string; expiresAt: number; entries: Map<string, BadgeEntry>; queue: BadgeEntry[]; draining: boolean; };
type RelationshipEvent = { id?: unknown; user?: { id?: unknown; }; };
type Preferences = { enabled?: boolean; showFriendsInChat?: boolean; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };

interface Host {
    settings: { define(schema: {
        friendshipRanksEnabled: Switch;
        friendshipRanksOpen: { type: "button"; title: string; onPress(): void; };
        friendshipRanksShowFriendsInChat?: Switch;
    }): { readonly friendshipRanksEnabled: boolean; readonly friendshipRanksShowFriendsInChat?: boolean; }; };
    stores?: FriendshipDateStore;
    sleep?(milliseconds: number): Promise<void>;
    gateway?: Partial<Record<"relationshipAdd" | "relationshipUpdate" | "relationshipRemove", unknown>>;
    hook?(signal: unknown, handlers: { after(payload: RelationshipEvent, ok: boolean): void; }): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
    ui: {
        supportsRevocablePageOnClose?: boolean;
        supportsRevocablePageInput?: boolean;
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        addMessageHeaderDecoration?(options: { render(context: { userId: string; }): Badge | null; }): Decoration;
        addMemberDecoration?(options: { render(context: { userId: string; }): string | null; }): Decoration;
        addProfileSection?(options: { title: string; render(context: { userId?: string; }): Promise<string | null>; }): Decoration;
        addProfileTab?(options: { title: string; render(context: { userId?: string; }): Promise<Section[]>; }): Decoration;
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: (Section | Input)[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
}

const title = "Rang d’amitié";
const openLabel = "Consulter les rangs d’amitié";
const dayMs = 86_400_000;
const badgeLifetime = 30_000;
const maxBadgeEntries = 256;
const friendBadge: Badge = {
    text: "Ami",
    icons: [{
        color: 0xffa8aeb9,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M13 10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z" /><path fill="currentColor" d="M3 5v-.75C3 3.56 3.56 3 4.25 3s1.24.56 1.33 1.25C6.12 8.65 9.46 12 13 12h1a8 8 0 0 1 8 8 2 2 0 0 1-2 2 .21.21 0 0 1-.2-.15 7.65 7.65 0 0 0-1.32-2.3c-.15-.2-.42-.06-.39.17l.25 2c.02.15-.1.28-.25.28H9a2 2 0 0 1-2-2v-2.22c0-1.57-.67-3.05-1.53-4.37A15.85 15.85 0 0 1 3 5Z" /></svg>'
    }]
};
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

function rankFor(date: { observedAt: number; ms: number; }) {
    const days = Math.floor((date.observedAt - date.ms) / dayMs);
    return ranks.find(rank => days >= rank.days);
}

export function registerFriendshipRanks(host: Host, defaults: Preferences = {}, now = Date.now) {
    const { ui, stores } = host;
    if (ui.supportsRevocablePageOnClose !== true || typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function"
        || typeof ui.openRevocablePage !== "function" || typeof stores?.sql !== "function" || typeof host.onUnload !== "function"
        || typeof host.onAccountSwitch !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const cache = stores;
    const wait = typeof host.sleep === "function" ? host.sleep.bind(host) : undefined;
    const addBadge = wait && typeof ui.addMessageHeaderDecoration === "function" ? ui.addMessageHeaderDecoration.bind(ui) : undefined;
    let active = true;
    let observedAccount: string | null | undefined;
    let offered: Selection | undefined;
    let pending: Selection | undefined;
    let page: Page | undefined;
    let pageUser: string | undefined;
    let badge: Decoration | undefined;
    let memberBadge: Decoration | undefined;
    let profileSection: Decoration | undefined;
    let profileTab: Decoration | undefined;
    let profileGeneration = 0;
    const removedFriends = new Set<string>();
    const scopes: Partial<Record<Surface, BadgeScope>> = {};
    const settings = host.settings.define({
        friendshipRanksEnabled: {
            type: "switch", title: "Afficher les rangs d’amitié", default: defaults.enabled === true, onChange() {
                invalidate();
                refreshBadge();
                refreshProfile();
            }
        },
        friendshipRanksOpen: { type: "button", title: openLabel, onPress: browse },
        ...(addBadge && {
            friendshipRanksShowFriendsInChat: {
                type: "switch" as const, title: "Afficher un badge sur les messages de mes amis",
                default: defaults.showFriendsInChat === true, onChange: refreshBadge
            }
        })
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
        pageUser = undefined;
        try { previous?.revoke(); } catch { }
    }

    function notice(text: string) { try { ui.toast?.(text); } catch { } }

    function badgeAccount(surface: Surface) {
        const scope = foreground();
        if (surface === "rank") return scope?.account;
        if (settings.friendshipRanksShowFriendsInChat === true && scope?.channel) return scope.account;
    }

    function refreshBadge() {
        scopes.chat = scopes.rank = undefined;
        redrawBadge("chat");
        redrawBadge("rank");
    }

    function redrawBadge(surface: Surface, user?: string) {
        try { (surface === "rank" ? memberBadge : badge)?.update?.(user); } catch { }
    }

    function validBadgeScope(surface: Surface, scope: BadgeScope) {
        return scopes[surface] === scope && now() < scope.expiresAt && badgeAccount(surface) === scope.account;
    }

    async function readBadges(surface: Surface, state: BadgeScope) {
        try {
            while (state.queue.length && validBadgeScope(surface, state)) {
                const entries = state.queue.splice(0, maxFriendBadgeBatch).filter(entry => state.entries.get(entry.user) === entry);
                if (entries.length === 0) continue;
                const friends = await readFriendBadgeDates(cache, state.account, entries.map(entry => entry.user), surface === "rank" ? now : undefined);
                if (!validBadgeScope(surface, state)) return;
                for (const entry of entries) {
                    if (state.entries.get(entry.user) !== entry) continue;
                    entry.friend = friends.has(entry.user);
                    const date = friends.get(entry.user);
                    if (date) entry.rank = rankFor(date)?.title;
                    if (entry.friend) redrawBadge(surface, entry.user);
                }
            }
        } finally { state.draining = false; }
    }

    function badgeFor(surface: Surface, userId: string) {
        const account = badgeAccount(surface);
        if (!account || !wait || !isSnowflake(userId) || userId === account || removedFriends.has(userId)) return;
        let scope = scopes[surface];
        if (!scope || !validBadgeScope(surface, scope)) {
            const previous = scope;
            const expiresAt = now() + badgeLifetime;
            if (!Number.isFinite(expiresAt)) return;
            scope = scopes[surface] = { account, expiresAt, entries: new Map(), queue: [], draining: false };
            const expire = () => {
                if (scopes[surface] !== scope) return;
                scopes[surface] = undefined;
                redrawBadge(surface);
            };
            void Promise.resolve().then(() => {
                if (previous && scopes[surface] === scope) redrawBadge(surface);
                return wait(badgeLifetime);
            }).then(expire, expire);
        }
        const entry = scope.entries.get(userId);
        if (entry) return entry;
        if (scope.entries.size >= maxBadgeEntries) return;
        const candidate = { user: userId };
        scope.entries.set(userId, candidate);
        scope.queue.push(candidate);
        if (!scope.draining) {
            scope.draining = true;
            void Promise.resolve().then(() => readBadges(surface, scope)).catch(() => undefined);
        }
    }

    function relationshipChanged(payload: RelationshipEvent, ok: boolean, removed: boolean) {
        const user = payload?.id ?? payload?.user?.id;
        if (ok !== true || !isSnowflake(user) || (payload?.user?.id != null && payload.user.id !== user)) return;
        if (foreground()) {
            if (pageUser === user || pending?.user === user) invalidate();
            if (removed) {
                if (removedFriends.size >= maxBadgeEntries) removedFriends.clear();
                removedFriends.add(user);
            } else removedFriends.delete(user);
            profileGeneration++;
            profileSection?.update?.(user);
            profileTab?.update?.(user);
        }
        for (const surface of ["chat", "rank"] as const) {
            const scope = scopes[surface];
            if (!scope || !validBadgeScope(surface, scope) || !scope.entries.has(user)) continue;
            // A removal revokes the badge even while the old row is still in the cache.
            if (removed) scope.entries.set(user, { user, friend: false });
            else scope.entries.delete(user);
            scope.queue = scope.queue.filter(entry => entry.user !== user);
            redrawBadge(surface, user);
        }
    }

    async function rankSections(store: FriendshipDateStore, selection: Selection): Promise<Section[]> {
        if (removedFriends.has(selection.user)) return [];
        const date = await readFriendshipDate(store, selection.account, selection.user, now);
        if (!date) return [];
        const rank = rankFor(date);
        return rank ? [
            { type: "text", title: rank.title, text: rank.text },
            { type: "text", text: formatFriendshipDate(date) }
        ] : [];
    }

    async function profileRank({ userId }: { userId?: string }): Promise<Section[]> {
        const scope = foreground();
        if (!scope || !isSnowflake(userId) || userId === scope.account || removedFriends.has(userId)) return [];
        const version = profileGeneration;
        try {
            const result = await rankSections(cache, { ...scope, user: userId });
            return version === profileGeneration && sameScope(scope, foreground()) ? result : [];
        } catch { return []; }
    }

    function refreshProfile() {
        profileGeneration++;
        if (!active || !settings.friendshipRanksEnabled) {
            profileSection?.();
            profileTab?.();
            profileSection = profileTab = undefined;
            removedFriends.clear();
            return;
        }
        profileSection ??= ui.addProfileSection?.({ title, async render(ctx) {
            return (await profileRank(ctx))[0]?.title ?? null;
        } });
        // Desktop maps profile tabs to an action on the message author's menu.
        profileTab ??= ui.addProfileTab?.({ title, render: profileRank });
    }

    async function lookup(store: FriendshipDateStore, selection: Selection) {
        const current = () => pending === selection && sameScope(selection, foreground());
        let next: Page | undefined;
        try {
            const sections = await rankSections(store, selection);
            if (!current()) return;
            if (!sections.length) return notice("Aucun rang d’amitié disponible pour ce profil.");
            next = open({
                title, sections,
                onClose() { if (next && page === next) { page = undefined; pageUser = undefined; } }
            });
            if (current()) { page = next; pageUser = selection.user; }
            else next.revoke();
        } catch {
            if (current()) notice("Impossible de vérifier le rang d’amitié dans le cache de Discord.");
        } finally {
            if (pending === selection) pending = undefined;
        }
    }

    function browse() {
        const scope = foreground();
        if (!scope || pending) return;
        invalidate();
        let next: Page | undefined;
        const sections: (Section | Input)[] = [];
        if (ui.supportsRevocablePageInput) sections.push({
            type: "input", label: "Identifiant Discord d’un ami", maxLength: 20,
            onSubmit(text) {
                if (!next || next !== page || !sameScope(scope, foreground()) || pending) return;
                const user = typeof text === "string" && text.trim();
                if (!isSnowflake(user) || user === scope.account) return notice("Saisis l’identifiant Discord d’un ami.");
                invalidate();
                pending = { ...scope, user };
                void lookup(cache, pending);
            }
        });
        else sections.push({ type: "text", text: "Choisis Rang d’amitié dans le menu d’un ami pour consulter son rang." });
        for (const rank of [...ranks].reverse()) sections.push({ type: "text", title: rank.title, text: rank.text });
        try {
            next = open({ title: openLabel, sections, onClose() { if (page === next) page = undefined; } });
            if (sameScope(scope, foreground())) page = next;
            else next.revoke();
        } catch { notice("Impossible d’ouvrir les rangs d’amitié."); }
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
    if (addBadge) badge = addBadge({ render: ({ userId }) => badgeFor("chat", userId)?.friend ? friendBadge : null });
    // The Windows host draws this same decoration beside names on profile popouts,
    // the full profile, DM rows and the member list. Keep the label short.
    if (wait && ui.addMemberDecoration) {
        try { memberBadge = ui.addMemberDecoration({ render: ({ userId }) => badgeFor("rank", userId)?.rank ?? null }); } catch { }
    }
    if (addBadge || memberBadge || ui.addProfileTab || ui.addProfileSection) {
        for (const event of ["relationshipAdd", "relationshipUpdate", "relationshipRemove"] as const) {
            const signal = host.gateway?.[event];
            if (signal == null) continue;
            try { host.hook?.(signal, { after: (payload, ok) => relationshipChanged(payload, ok, event === "relationshipRemove") }); } catch { }
        }
    }

    host.onAccountSwitch(account => {
        observedAccount = account;
        removedFriends.clear();
        profileGeneration++;
        profileSection?.update?.();
        profileTab?.update?.();
        invalidate();
        refreshBadge();
    });
    host.onUnload(() => {
        active = false;
        refreshProfile();
        invalidate();
        scopes.chat = scopes.rank = undefined;
        try { memberBadge?.(); } catch { }
        memberBadge = undefined;
        const removeBadge = badge;
        badge = undefined;
        try { removeBadge?.(); } catch { }
        try { removeAction(); } catch { }
    });
    return {
        title: "FriendshipRanks", description: "Indique le rang d’amitié établi à partir du cache local de Discord.",
        enabledSetting: "friendshipRanksEnabled" as const, buttons: [{ label: openLabel, onPress: browse }],
        refresh() {
            refreshBadge();
            refreshProfile();
        }
    };
}
