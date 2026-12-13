/*
 * Midnightcord port of Vencord PauseInvitesForever by Dolfies and amia.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { safeProfileName } from "./save-profile-fields.mts";

type Place = { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
type Context = Place & { target: string; id: string; };
type Scope = { account: string; guild: string; channel: string; };
type Guild = { name: string; owner: string; features: string[]; };
type Response = { status: number; ok: boolean; text(): string; };

interface Host {
    discord?: {
        getForForeground?(account: string, path: string): Promise<Response>;
        patchForForeground?(account: string, path: string, body: { features: string[]; }): Promise<Response>;
    };
    settings: { define(schema: {
        pauseInvitesForeverEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        pauseInvitesForeverOpen: { type: "button"; title: string; onPress(): void; };
    }): { readonly pauseInvitesForeverEnabled: boolean; }; };
    ui: {
        currentPlace?(): Place;
        addMenuAction?(options: {
            target: "guild"; label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        choose?(options: { title: string; message: string; options: { label: string; danger?: boolean; }[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const paused = "INVITES_DISABLED";
const action = "Suspendre les invitations sans limite";
const alreadyPaused = "Les invitations sont déjà en pause pour ce serveur.";
const unavailable = "Impossible de vérifier le réglage des invitations de ce serveur.";
const permissionRequired = "La permission Gérer le serveur est requise.";
const settingsChanged = "Les réglages du serveur ont changé. Rouvre le menu pour recommencer.";
const administrator = 1n << 3n;
const manageGuild = 1n << 5n;

function object(input: unknown): Record<string, unknown> | undefined {
    if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
}

function readJson(response: Response, maxLength: number) {
    if (!response.ok || response.status !== 200) return;
    const text = response.text();
    if (typeof text === "string" && text.length <= maxLength) return object(JSON.parse(text));
}

function readGuild(response: Response, expectedGuild: string): Guild | undefined {
    const row = readJson(response, 2 * 1024 * 1024);
    if (!row || row.id !== expectedGuild || row.unavailable === true || !isSnowflake(row.owner_id)
        || !Array.isArray(row.features) || row.features.length > 128) return;
    const suppliedName = safeProfileName(row.name);
    const name = suppliedName && suppliedName.length <= 100 ? suppliedName : `Serveur ${expectedGuild}`;
    const features = new Set<string>();
    for (const feature of row.features) {
        if (typeof feature !== "string" || !/^[A-Z][A-Z0-9_]{0,79}(?![\s\S])/.test(feature) || features.has(feature)) return;
        features.add(feature);
    }
    return { name, owner: row.owner_id, features: [...features] };
}

function canManage(response: Response) {
    const value = readJson(response, 2_048)?.permissions;
    return typeof value === "string" && /^(?:0|[1-9]\d{0,79})(?![\s\S])/.test(value)
        && Boolean(BigInt(value) & (administrator | manageGuild));
}

function sameScope(first: Scope | undefined, second: Scope | undefined) {
    return first !== undefined && first.account === second?.account && first.guild === second.guild && first.channel === second.channel;
}

function sameGuild(before: Guild, after: Guild) {
    return before.owner === after.owner && before.name === after.name && before.features.length === after.features.length
        && after.features.every(feature => before.features.includes(feature));
}

export function registerPauseInvitesForever(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { discord, ui } = host;
    if (typeof discord?.getForForeground !== "function" || typeof discord.patchForForeground !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.addMenuAction !== "function" || typeof ui.choose !== "function"
        || typeof ui.toast !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const patch = discord.patchForForeground.bind(discord);
    const getPlace = ui.currentPlace.bind(ui);
    const choose = ui.choose.bind(ui);
    const toast = ui.toast.bind(ui);
    let loaded = true;
    let trackedAccount: string | null | undefined;
    let offered: Scope | undefined;
    let pending: Scope | undefined;
    let updating: Scope | undefined;
    const settings = host.settings.define({
        pauseInvitesForeverEnabled: {
            type: "switch", default: defaults.enabled === true,
            title: "Pause des invitations dans le menu du serveur", onChange: invalidate
        },
        pauseInvitesForeverOpen: { type: "button", title: action, onPress: openFromSettings }
    });

    function invalidate() {
        offered = undefined;
        pending = undefined;
    }

    function place(): Scope | undefined {
        if (!loaded || settings.pauseInvitesForeverEnabled !== true) return;
        try {
            const { currentUserId: account, guildId: guild, channelId: channel } = getPlace();
            if (isSnowflake(account) && isSnowflake(guild) && isSnowflake(channel)
                && (trackedAccount === undefined || trackedAccount === account)) return { account, guild, channel };
        } catch { }
    }

    function picked(context: Context) {
        const scope = place();
        if (scope && context.target === "guild" && context.id === scope.guild
            && (context.guildId == null || context.guildId === scope.guild)
            && (context.channelId == null || context.channelId === scope.channel)
            && (context.currentUserId == null || context.currentUserId === scope.account)) return scope;
    }

    function notice(text: string) { try { toast(text); } catch { } }

    async function apply(selection: Scope) {
        const current = () => pending === selection && sameScope(selection, place());
        const path = "/guilds/" + selection.guild;
        try {
            const initial = await get(selection.account, path);
            if (!current()) return;
            const guild = readGuild(initial, selection.guild);
            if (!guild) return notice(unavailable);
            if (guild.features.includes(paused)) return notice(alreadyPaused);
            if (guild.owner !== selection.account) {
                const permissions = await get(selection.account, `${path}/permissions/member/${selection.account}`);
                if (!current()) return;
                if (!canManage(permissions)) return notice(permissionRequired);
            }
            const confirmed = await choose({
                title: action,
                message: `Dans « ${guild.name} », les invitations ne permettront plus de rejoindre le serveur jusqu’à leur réactivation dans les paramètres Discord.`,
                options: [{ label: "Suspendre les invitations", danger: true }, { label: "Annuler" }]
            });
            if (confirmed !== 0 || !current()) return;
            const latest = await get(selection.account, path);
            if (!current()) return;
            const next = readGuild(latest, selection.guild);
            if (!next) return notice(unavailable);
            if (next.features.includes(paused)) return notice(alreadyPaused);
            if (!sameGuild(guild, next)) return notice(settingsChanged);
            // Discord checks the live permission again on PATCH. Preserve all feature values
            // from the latest read and serialize sends from this component.
            updating = selection;
            const updated = await patch(selection.account, path, { features: [...next.features, paused] });
            if (!current()) return;
            if (updated.status === 403) return notice(permissionRequired);
            if (updated.status === 429) return notice("Discord limite les modifications. Réessaie dans un moment.");
            const result = readGuild(updated, selection.guild);
            notice(result?.features.includes(paused) ? "Les invitations sont suspendues." : "Discord n’a pas confirmé la pause des invitations.");
        } catch {
            if (current()) notice(updating === selection ? "Discord n’a pas confirmé la pause des invitations." : unavailable);
        } finally {
            if (pending === selection) pending = undefined;
            if (updating === selection) updating = undefined;
        }
    }

    function openFromSettings() {
        const selection = place();
        if (selection) begin(selection);
        else notice("Active le module et ouvre le serveur concerné.");
    }

    function begin(selection: Scope) {
        if (pending || updating) return;
        pending = selection;
        void apply(selection);
    }

    const removeAction = ui.addMenuAction({
        target: "guild", label: action,
        visible(context) {
            offered = picked(context);
            return offered !== undefined;
        },
        onPress(context) {
            const selection = offered;
            offered = undefined;
            if (selection && sameScope(selection, picked(context))) begin(selection);
        }
    });
    host.onAccountSwitch(account => { trackedAccount = account; invalidate(); });
    host.onUnload(() => {
        loaded = false;
        invalidate();
        try { removeAction(); } catch { }
    });
    return {
        title: "PauseInvitesForever",
        description: "Suspend les invitations du serveur actif sans échéance après vérification des permissions et confirmation.",
        buttons: [{ label: action, onPress: openFromSettings }]
    };
}
