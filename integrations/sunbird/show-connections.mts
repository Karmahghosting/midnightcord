/*
 * Midnightcord port of the ShowConnections profile list.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { inspectSecretText } from "./secret-guard-detector.mts";

type Place = { currentUserId: string; channelId: string | null; guildId: string | null; };
type Menu = { target: string; id: string; userId?: string; currentUserId?: string | null; };
type Selection = { place: Place; userId: string; };
type Button = { label: string; onPress(): void; };
type Buttons = { type: "buttons"; buttons: Button[]; };
type Text = { type: "text"; title?: string; text: string; };
type Page = { revoke(): void; };
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Remove = () => void;

interface Host {
    settings: { define(schema: { showConnectionsEnabled: Switch; }): { readonly showConnectionsEnabled: boolean; }; };
    discord?: {
        getForForeground?(accountId: string, path: string): Promise<{ ok: boolean; status: number; text(): string; }>;
    };
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        supportsRevocablePageOnClose?: true;
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: Menu): boolean; onPress(context: Menu): void;
        }): Remove;
        openRevocablePage?(options: { title: string; sections: (Text | Buttons)[]; onClose(): void; }): Page;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
}

const pageTitle = "Comptes liés";
const maxProfileLength = 128 * 1024;
const maxAccounts = 32;
const secretAssignment = /^(?:(?:access|bot|refresh|session)[_ -]?)?(?:api[_ -]?key|token|password|secret|authorization)\s*[:=]/iu;
const platformNames: Record<string, string> = {
    "amazon-music": "Amazon Music", battlenet: "Battle.net", bluesky: "Bluesky", bungie: "Bungie.net",
    crunchyroll: "Crunchyroll", domain: "Site web", ebay: "eBay", epicgames: "Epic Games",
    facebook: "Facebook", github: "GitHub", instagram: "Instagram", leagueoflegends: "League of Legends", mastodon: "Mastodon",
    paypal: "PayPal", playstation: "PlayStation", reddit: "Reddit", riotgames: "Riot Games", roblox: "Roblox",
    spotify: "Spotify", steam: "Steam", tiktok: "TikTok", twitch: "Twitch", twitter: "X", x: "X", xbox: "Xbox", youtube: "YouTube"
};

function own(value: unknown, key: string): unknown {
    if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)) {
        return Reflect.get(value, key);
    }
}

function connections(text: string, userId: string) {
    if (typeof text !== "string" || text.length > maxProfileLength) return;
    const profile: unknown = JSON.parse(text);
    if (own(own(profile, "user"), "id") !== userId) return;

    // The global profile contains its displayed connections. The full account-connections
    // response is a different endpoint and must never be consulted here.
    const rows = own(profile, "connected_accounts");
    if (!Array.isArray(rows) || rows.length > maxAccounts) return;
    const result = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const visibility = own(row, "visibility");
        if ((visibility !== undefined && visibility !== 1) || own(row, "revoked") === true
            || own(row, "show_on_profile") === false || own(row, "private") === true) continue;
        const type = own(row, "type");
        const name = own(row, "name");
        if (typeof type !== "string" || !/^[a-z][a-z\d_-]{0,31}(?![\s\S])/.test(type)
            || typeof name !== "string" || name.length < 1 || name.length > 128 || name !== name.trim()
            || /[\p{C}\u2028\u2029]/u.test(name)) continue;
        const examined = name.normalize("NFKC");
        if (examined.includes("://") || secretAssignment.test(examined) || inspectSecretText(examined).length) continue;
        const key = type + ":" + name;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ platform: Object.hasOwn(platformNames, type) ? platformNames[type] : type, name, verified: own(row, "verified") === true });
    }
    return result;
}

function samePlace(before: Place, after: Place | undefined) {
    return before.currentUserId === after?.currentUserId && before.channelId === after.channelId && before.guildId === after.guildId;
}

export function registerShowConnections(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { discord, ui } = host;
    if (typeof discord?.getForForeground !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.addMenuAction !== "function" || typeof ui.openRevocablePage !== "function"
        || ui.supportsRevocablePageOnClose !== true || typeof ui.copy !== "function" || typeof ui.toast !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const where = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const toast = ui.toast.bind(ui);
    let active = true;
    let trackedAccount: string | null | undefined;
    let selected: Selection | undefined;
    let page: { ticket: object; view: Page; } | undefined;
    let inFlight: Selection | undefined;
    let queued: Selection | undefined;
    const settings = host.settings.define({
        showConnectionsEnabled: {
            type: "switch", title: "Afficher les comptes liés aux profils", default: defaults.enabled === true, onChange: revoke
        }
    });

    function foreground(): Place | undefined {
        if (!active || settings.showConnectionsEnabled !== true) return;
        try {
            const view = where();
            if (isSnowflake(view?.currentUserId) && (trackedAccount === undefined || trackedAccount === view.currentUserId)
                && (view.channelId == null || isSnowflake(view.channelId)) && (view.guildId == null || isSnowflake(view.guildId))) {
                return { currentUserId: view.currentUserId, channelId: view.channelId ?? null, guildId: view.guildId ?? null };
            }
        } catch { }
    }

    function closePage() {
        const previous = page;
        page = undefined;
        previous?.view.revoke();
    }

    function revoke() {
        selected = undefined;
        queued = undefined;
        closePage();
    }

    function select(place: Place, userId: string) {
        if (selected && selected.userId === userId && samePlace(selected.place, place)) return selected;
        revoke();
        return selected = { place, userId };
    }

    function stillSelected(selection: Selection) {
        return selected === selection && samePlace(selection.place, foreground());
    }

    async function read(selection: Selection) {
        if (!stillSelected(selection)) return;
        if (inFlight) {
            if (inFlight !== selection) queued = selection;
            return;
        }
        inFlight = selection;
        try {
            closePage();
            const response = await get(selection.place.currentUserId, "/users/" + selection.userId + "/profile");
            if (!stillSelected(selection)) return;
            const rows = response.ok === true && response.status === 200 ? connections(response.text(), selection.userId) : undefined;
            if (!stillSelected(selection)) return;
            if (!rows) {
                toast("Impossible de lire les comptes liés à ce profil.");
                return;
            }
            const ticket = {};
            const sections: (Text | Buttons)[] = [];
            for (const { platform, name, verified } of rows) {
                sections.push(
                    { type: "text", title: platform, text: name + (verified ? " · vérifié" : "") },
                    { type: "buttons", buttons: [{ label: "Copier le nom " + platform, onPress() {
                        if (page?.ticket === ticket && stillSelected(selection)) copy(name);
                    } }] }
                );
            }
            if (!sections.length) sections.push({ type: "text", text: "Ce profil n’affiche aucun compte lié." });
            const view = open({
                title: pageTitle,
                sections,
                onClose() { if (page?.ticket === ticket) page = undefined; }
            });
            if (stillSelected(selection)) page = { ticket, view };
            else view.revoke();
        } catch {
            if (stillSelected(selection)) toast("Impossible de lire les comptes liés à ce profil.");
        } finally {
            inFlight = undefined;
            const next = queued;
            queued = undefined;
            if (next) void read(next);
        }
    }

    function menuPlace(context: Menu) {
        const place = foreground();
        if (place && context.target === "user" && isSnowflake(context.id)
            && (context.userId === undefined || context.userId === context.id)
            && context.currentUserId === place.currentUserId) return place;
    }

    const removeMenu = ui.addMenuAction({
        target: "user",
        label: "Afficher les comptes liés",
        visible: context => menuPlace(context) !== undefined,
        onPress(context) {
            const place = menuPlace(context);
            if (place) void read(select(place, context.id));
        }
    });
    host.onAccountSwitch(id => {
        trackedAccount = isSnowflake(id) ? id : null;
        revoke();
    });
    host.onUnload(() => {
        if (!active) return;
        active = false;
        revoke();
        removeMenu();
    });
    return { title: "ShowConnections", description: "Affiche les comptes liés au profil Discord sélectionné depuis son menu utilisateur." };
}
