/*
 * Midnightcord port of Vencord NewGuildSettings.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type SwitchKey = "newGuildSettingsEnabled" | "newGuildSettingsMute" | "newGuildSettingsEveryone"
    | "newGuildSettingsRoles" | "newGuildSettingsHighlights" | "newGuildSettingsEvents";
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Level = "all" | "mentions" | "none";
type LevelSetting = { type: "select"; title: string; default: string; options: { label: string; value: string; }[]; onChange(): void; };
type ReadResponse = { ok: boolean; text(): string; };
type Preferences = {
    muted: boolean;
    suppressEveryone: boolean;
    suppressRoles: boolean;
    suppressHighlights: boolean;
    muteScheduledEvents: boolean;
    messageNotifications?: Level;
};
type Defaults = { enabled?: boolean; guild?: boolean; everyone?: boolean; role?: boolean; highlights?: boolean; events?: boolean; messages?: number; };

interface Host {
    settings: { define(schema: Record<SwitchKey, Switch> & { newGuildSettingsMessages: LevelSetting; }):
        Readonly<Record<SwitchKey, boolean> & { newGuildSettingsMessages: string; }>; };
    discord?: {
        foregroundUser?(): string | null;
        getForForeground?(account: string, route: string): Promise<ReadResponse>;
        applyNewGuildNotificationsForForeground?(account: string, guild: string, joinedAt: string, settings: Preferences):
            Promise<"applied" | "refused" | "unconfirmed">;
    };
    gateway?: { guildCreate?: unknown; };
    on?(signal: unknown, handler: (event: unknown) => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const recentJoinMs = 120_000;
const maxMembershipBytes = 32 * 1024;
const maxPending = 8;
const maxTracked = 128;
const levels: Partial<Record<string, Level>> = { "0": "all", "1": "mentions", "2": "none" };
const levelOptions = [
    { label: "Tous les messages", value: "0" },
    { label: "Mentions uniquement", value: "1" },
    { label: "Aucune notification", value: "2" },
    { label: "Réglage du serveur", value: "3" }
];
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function joinedTime(value: unknown) {
    if (typeof value !== "string" || !isoTimestamp.test(value)) return;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
}

function joinCandidate(event: unknown, account: string) {
    const payload = object(event);
    const fields = object(payload?.properties) ?? payload;
    const guild = fields?.id ?? payload?.id;
    const owner = fields?.owner_id ?? payload?.owner_id;
    const joined = joinedTime(payload?.joined_at);
    if (!isSnowflake(guild) || !isSnowflake(owner) || owner === account || joined === undefined
        || payload?.unavailable === true || payload?.lurker === true || payload?.pending === true
        || object(payload?.member)?.pending === true) return;
    return { guild, joined };
}

function ownJoinedAt(response: ReadResponse, account: string, guild: string, expected: number) {
    if (!response.ok) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > maxMembershipBytes) return;
    const member = object(JSON.parse(text));
    if (!member || object(member.user)?.id !== account || (member.guild_id != null && member.guild_id !== guild)
        || member.pending === true || typeof member.joined_at !== "string" || joinedTime(member.joined_at) !== expected) return;
    return member.joined_at;
}

export function registerNewGuildSettings(host: Host, defaults: Defaults = {}, now = Date.now) {
    const { discord, gateway } = host;
    if (typeof discord?.foregroundUser !== "function" || typeof discord.getForForeground !== "function"
        || typeof discord.applyNewGuildNotificationsForForeground !== "function" || gateway?.guildCreate == null
        || typeof host.on !== "function" || typeof host.onAccountSwitch !== "function" || typeof host.onUnload !== "function") return;
    const foreground = discord.foregroundUser.bind(discord);
    const read = discord.getForForeground.bind(discord);
    const apply = discord.applyNewGuildNotificationsForForeground.bind(discord);
    const recentlyChecked = new Map<string, number>();
    let active = true;
    let selected: string | undefined;
    let expectedAccount: string | null | undefined;
    let epoch = 0;
    let generation = 0;
    let pending = 0;

    function currentAccount() {
        try {
            const id = foreground();
            if (isSnowflake(id)) return id;
        } catch { }
    }

    function reset() {
        generation++;
        epoch = now();
        recentlyChecked.clear();
        selected = active ? (expectedAccount === undefined ? currentAccount() : expectedAccount ?? undefined) : undefined;
    }

    const toggle = (title: string, value: boolean): Switch => ({ type: "switch", title, default: value, onChange: reset });
    const settings = host.settings.define({
        newGuildSettingsEnabled: toggle("Appliquer mes notifications aux nouveaux serveurs", defaults.enabled === true),
        newGuildSettingsMute: toggle("Mettre le serveur en sourdine", defaults.guild !== false),
        newGuildSettingsEveryone: toggle("Masquer les mentions @everyone et @here", defaults.everyone !== false),
        newGuildSettingsRoles: toggle("Masquer les mentions de rôle", defaults.role !== false),
        newGuildSettingsHighlights: toggle("Masquer les messages à la une", defaults.highlights !== false),
        newGuildSettingsEvents: toggle("Mettre les événements en sourdine", defaults.events !== false),
        newGuildSettingsMessages: {
            type: "select", title: "Notifications de messages", options: levelOptions,
            default: Object.hasOwn(levels, String(defaults.messages)) ? String(defaults.messages) : "3",
            onChange: reset
        }
    });

    async function applyOnJoin(event: unknown) {
        const account = currentAccount();
        if (selected === undefined && expectedAccount === undefined) selected = account;
        if (!active || settings.newGuildSettingsEnabled !== true || !account || account !== selected || pending >= maxPending) return;
        const candidate = joinCandidate(event, account);
        const observed = now();
        if (!candidate || candidate.joined < epoch || candidate.joined > observed || observed - candidate.joined > recentJoinMs) return;
        const { guild, joined } = candidate;
        const key = guild + ":" + joined;
        for (const [id, at] of recentlyChecked) {
            if (observed - at > recentJoinMs) recentlyChecked.delete(id);
        }
        if (recentlyChecked.has(key) || recentlyChecked.size >= maxTracked) return;
        recentlyChecked.set(key, observed);
        const expected = generation;
        const stillCurrent = () => {
            const elapsed = now() - joined;
            return active && settings.newGuildSettingsEnabled === true && expected === generation
                && currentAccount() === account && elapsed >= 0 && elapsed <= recentJoinMs;
        };
        pending++;
        try {
            const member = await read(account, "/users/@me/guilds/" + guild + "/member");
            if (!stillCurrent()) return;
            const proof = ownJoinedAt(member, account, guild, joined);
            if (!proof || !stillCurrent()) return;
            const level = settings.newGuildSettingsMessages;
            await apply(account, guild, proof, {
                muted: settings.newGuildSettingsMute,
                suppressEveryone: settings.newGuildSettingsEveryone,
                suppressRoles: settings.newGuildSettingsRoles,
                suppressHighlights: settings.newGuildSettingsHighlights,
                muteScheduledEvents: settings.newGuildSettingsEvents,
                ...(Object.hasOwn(levels, level) && { messageNotifications: levels[level] })
            });
        } catch { }
        finally { pending--; }
    }

    reset();
    host.onAccountSwitch(account => { expectedAccount = account; reset(); });
    host.onUnload(() => { active = false; reset(); });
    host.on(gateway.guildCreate, event => { void applyOnJoin(event); });
    return {
        title: "Notifications des nouveaux serveurs",
        description: "Applique tes préférences de notification quand tu rejoins un serveur.",
        enabledSetting: "newGuildSettingsEnabled" as const
    };
}
