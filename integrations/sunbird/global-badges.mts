/*
 * Midnightcord port of the GlobalBadges directory by HypedDomi, Wolfie and thororen.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { globalBadgeModStyles, globalBadgeProviders } from "./global-badges-settings.mjs";
import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type ModStyle = typeof globalBadgeModStyles[number]["value"];
type ProviderSetting = typeof globalBadgeProviders[number]["key"];
type Select = { type: "select"; title: string; default: ModStyle; options: { value: ModStyle; label: string; }[]; onChange(): void; };
type Settings = Readonly<{ globalBadgesEnabled: boolean; globalBadgesModStyle: ModStyle; } & Record<ProviderSetting, boolean>>;
type Place = { accountId: string; channelId: string | null; guildId: string | null; };
type Selection = Place & { userId: string; };
type UserMenu = { target: string; id: string; userId?: string; currentUserId?: string | null; };
type Directory = Record<string, unknown>;
type Section = { type: "text"; text: string; };
type Page = { revoke(): void; };
type ProfileHandle = { (): void; update?(userId?: string): void; };
type Profile = { userId?: string; currentUserId?: string | null; };
type Buttons = { type: "buttons"; buttons: { label: string; onPress(): void; }[]; };

interface Host {
    discord?: { foregroundUser?(): string | null; };
    settings: { define(schema: { globalBadgesEnabled: Switch; globalBadgesModStyle: Select; } & Record<ProviderSetting, Switch>): Settings; };
    fetch?(url: string, init: { method: "GET"; }): Promise<{ status: number; ok: boolean; text(): string; }>;
    sleep?(milliseconds: number): Promise<void>;
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        supportsRevocablePageOnClose?: true;
        addProfileSection?(options: { title: string; render(context: Profile): string | null; }): ProfileHandle;
        addProfileTab?(options: { title: string; render(context: Profile): (Section | Buttons)[]; }): ProfileHandle;
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: UserMenu): boolean; onPress(context: UserMenu): void;
        }): () => void;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): Page;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const directoryUrl = "https://badges.equicord.org/users";
const title = "Badges communautaires";
const unavailable = "Impossible de charger l’annuaire GlobalBadges.";
const directoryLifetime = 30 * 60_000;
const maxDirectoryLength = 8 * 1024 * 1024;
const maxBadgeEntries = 128;
const maxVisibleBadges = 24;
const maxTooltipLength = 120;

function record(value: unknown): Directory | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Directory;
}

function readDirectory(text: string) {
    if (typeof text !== "string" || text.length < 1 || text.length > maxDirectoryLength) return;
    const directory = record(JSON.parse(text));
    if (directory && Object.hasOwn(directory, "users")) return record(directory.users);
}

function badgeSections(directory: Directory, userId: string, selectedProviders: ReadonlyMap<string, string>, style: ModStyle): Section[] | undefined {
    if (!Object.hasOwn(directory, userId)) return [];
    const rows = directory[userId];
    if (!Array.isArray(rows) || rows.length > maxBadgeEntries) return;
    const badges: Section[] = [];
    const seen = new Set<string>();
    for (const raw of rows) {
        const row = record(raw);
        if (!row || typeof row.mod !== "string") return;
        const provider = row.mod.toLowerCase();
        const label = selectedProviders.get(provider);
        if (!label) continue;
        if (typeof row.tooltip !== "string" || row.tooltip.length > maxTooltipLength
            || /[\p{Cc}\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u.test(row.tooltip)) return;
        const tooltip = row.tooltip.trim().normalize("NFC");
        if (!tooltip) return;
        const key = provider + ":" + tooltip;
        if (seen.has(key)) continue;
        seen.add(key);
        if (badges.length < maxVisibleBadges) {
            const text = style === "prefix" ? label + " - " + tooltip : style === "suffix" ? tooltip + " - " + label : tooltip;
            badges.push({ type: "text", text });
        }
    }
    return badges;
}

export function registerGlobalBadges(host: Host, defaults: Record<string, unknown> = {}, now = Date.now) {
    const { discord, ui } = host;
    if (typeof discord?.foregroundUser !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.addMenuAction !== "function" || typeof ui.openRevocablePage !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.toast !== "function"
        || typeof host.fetch !== "function" || typeof host.sleep !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const activeAccount = discord.foregroundUser.bind(discord);
    const where = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const toast = ui.toast.bind(ui);
    const fetch = host.fetch.bind(host);
    const sleep = host.sleep.bind(host);
    let active = true;
    let switchedAccount: string | null | undefined;
    let selected: Selection | undefined;
    let page: Page | undefined;
    let cache: { directory: Directory; ticket: object; cachedAt: number; } | undefined;
    let pending: Promise<Directory | undefined> | undefined;
    let profile: ProfileHandle | undefined;
    let tab: ProfileHandle | undefined;

    const settings = host.settings.define({
        globalBadgesEnabled: {
            type: "switch", title: "Consulter les badges communautaires", default: defaults.enabled === true,
            onChange() {
                refresh();
                if (settings.globalBadgesEnabled !== true) cache = undefined;
            }
        },
        globalBadgesModStyle: {
            type: "select", title: "Nom du fournisseur", default: globalBadgeModStyles.find(({ value }) => value === defaults.showModStyle)?.value ?? "none",
            options: Array.from(globalBadgeModStyles), onChange: refresh
        },
        ...Object.fromEntries(globalBadgeProviders.map(({ label, key, option }) => [key, {
            type: "switch", title: "Afficher les badges de " + label, default: defaults[option] !== false, onChange: refresh
        } satisfies Switch]))
    });

    function foreground(): Place | undefined {
        if (!active || settings.globalBadgesEnabled !== true) return;
        try {
            const place = where();
            if (!isSnowflake(place?.currentUserId) || activeAccount() !== place.currentUserId
                || (switchedAccount !== undefined && switchedAccount !== place.currentUserId)
                || (place.channelId != null && !isSnowflake(place.channelId)) || (place.guildId != null && !isSnowflake(place.guildId))) return;
            return { accountId: place.currentUserId, channelId: place.channelId ?? null, guildId: place.guildId ?? null };
        } catch { }
    }

    function menuPlace(context: UserMenu) {
        const place = foreground();
        if (place && context.target === "user" && isSnowflake(context.id) && context.userId === context.id
            && context.currentUserId === place.accountId) return place;
    }

    function current(selection: Selection) {
        if (selected !== selection) return false;
        const place = foreground();
        return selection.accountId === place?.accountId && selection.channelId === place.channelId && selection.guildId === place.guildId;
    }

    function revoke() {
        const previous = page;
        page = undefined;
        selected = undefined;
        try { previous?.revoke(); } catch { }
    }

    async function watch(selection: Selection, shown: Page) {
        try {
            while (page === shown && current(selection)) await sleep(1_000);
        } catch { }
        finally {
            if (page === shown && selected === selection) revoke();
        }
    }

    async function download() {
        const response = await fetch(directoryUrl, { method: "GET" });
        if (!active || settings.globalBadgesEnabled !== true || response.status !== 200 || response.ok !== true) return;
        const directory = readDirectory(response.text());
        if (!directory) return;
        const ticket = {};
        cache = { directory, ticket, cachedAt: now() };
        profile?.update?.();
        tab?.update?.();
        void sleep(directoryLifetime).then(() => {
            if (cache?.ticket === ticket) {
                cache = undefined;
                profile?.update?.();
                tab?.update?.();
            }
        }, () => {});
        return directory;
    }

    function loadDirectory() {
        const time = now();
        if (cache && time >= cache.cachedAt && time - cache.cachedAt < directoryLifetime) return Promise.resolve(cache.directory);
        cache = undefined;
        pending ??= download().finally(() => { pending = undefined; });
        return pending;
    }

    function providers() {
        return new Map(globalBadgeProviders.filter(({ key }) => settings[key] === true).map(({ mod, label }) => [mod, label]));
    }

    // Opening profiles never starts a download. Only the explicit button requests the full directory.
    function profileRows({ userId, currentUserId }: Profile): (Section | Buttons)[] {
        const place = foreground();
        if (!place || !isSnowflake(userId) || (currentUserId != null && place.accountId !== currentUserId)) return [];
        const selectedProviders = providers();
        if (!selectedProviders.size) return [];
        const age = cache && now() - cache.cachedAt;
        if (cache && age !== undefined && age >= 0 && age < directoryLifetime) {
            const rows = badgeSections(cache.directory, userId, selectedProviders, settings.globalBadgesModStyle);
            return rows?.length ? rows : [];
        }
        return [{ type: "buttons", buttons: [{ label: "Charger les badges communautaires", onPress() {
            const next = foreground();
            if (next?.accountId !== place.accountId || next.channelId !== place.channelId || next.guildId !== place.guildId) return;
            revoke();
            selected = { ...place, userId };
            void show(selected);
        } }] }];
    }

    function refresh() {
        revoke();
        if (!active || settings.globalBadgesEnabled !== true) {
            profile?.();
            tab?.();
            profile = tab = undefined;
            return;
        }
        profile ??= ui.addProfileSection?.({ title, render(ctx) {
            return profileRows(ctx).flatMap(row => row.type === "text" ? [row.text] : []).join(" · ") || null;
        } });
        tab ??= ui.addProfileTab?.({ title, render: profileRows });
        profile?.update?.();
        tab?.update?.();
    }

    async function show(selection: Selection) {
        if (!current(selection)) return;
        try {
            const selectedProviders = providers();
            const directory = selectedProviders.size ? await loadDirectory() : undefined;
            if (!current(selection)) return;
            const badges = selectedProviders.size
                ? directory && badgeSections(directory, selection.userId, selectedProviders, settings.globalBadgesModStyle) : [];
            if (!badges) {
                if (cache?.directory === directory) cache = undefined;
                revoke();
                toast(unavailable);
                return;
            }
            const view = open({
                title,
                sections: badges.length ? badges : [{ type: "text", text: "Aucun badge communautaire trouvé pour cet utilisateur." }],
                onClose() { if (selected === selection) revoke(); }
            });
            if (current(selection)) {
                page = view;
                void watch(selection, view);
            } else view.revoke();
        } catch {
            if (current(selection)) {
                revoke();
                toast(unavailable);
            }
        }
    }

    const remove = ui.addMenuAction({
        target: "user", label: "Voir les badges communautaires",
        visible: context => menuPlace(context) !== undefined,
        onPress(context) {
            const place = menuPlace(context);
            if (!place) return;
            revoke();
            const selection: Selection = { ...place, userId: context.id };
            selected = selection;
            void show(selection);
        }
    });
    host.onAccountSwitch(accountId => {
        switchedAccount = isSnowflake(accountId) ? accountId : null;
        refresh();
    });
    host.onUnload(() => {
        if (!active) return;
        active = false;
        refresh();
        cache = undefined;
        remove();
    });

    return {
        title: "GlobalBadges",
        refresh,
        description: "Consulte les badges communautaires depuis le menu utilisateur.",
        enabledSetting: "globalBadgesEnabled" as const
    };
}
