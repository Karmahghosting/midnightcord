/*
 * Midnightcord port of Vencord NewGuildSettings.
 * Copyright (c) 2022 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type SwitchKey = "newGuildSettingsEnabled" | "newGuildSettingsMute" | "newGuildSettingsEveryone"
    | "newGuildSettingsRoles" | "newGuildSettingsHighlights" | "newGuildSettingsEvents" | "newGuildSettingsMobilePush";
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Level = "all" | "mentions" | "none";
type LevelSetting = { type: "select"; title: string; default: string; options: { label: string; value: string; }[]; onChange(): void; };
type ReadResponse = { ok: boolean; text(): string; };
type GuildMenu = { target: string; id: string; guildId?: string; currentUserId: string | null; };
type Join = { account: string; guild: string; joined: number; canReapply: boolean; };
type Preferences = {
    muted: boolean;
    suppressEveryone: boolean;
    suppressRoles: boolean;
    suppressHighlights: boolean;
    muteScheduledEvents: boolean;
    messageNotifications?: Level;
    muteMobilePush?: boolean;
};
type Defaults = {
    enabled?: boolean; guild?: boolean; everyone?: boolean; role?: boolean; highlights?: boolean; events?: boolean; messages?: number;
    mobilePush?: boolean;
};

interface Host {
    settings: { define(schema: Record<Exclude<SwitchKey, "newGuildSettingsMobilePush">, Switch>
        & { newGuildSettingsMobilePush?: Switch; newGuildSettingsMessages: LevelSetting; }):
        Readonly<Record<Exclude<SwitchKey, "newGuildSettingsMobilePush">, boolean>
            & { newGuildSettingsMobilePush?: boolean; newGuildSettingsMessages: string; }>; };
    discord?: {
        foregroundUser?(): string | null;
        getForForeground?(account: string, route: string): Promise<ReadResponse>;
        applyNewGuildNotificationsForForeground?(account: string, guild: string, joinedAt: string, settings: Preferences):
            Promise<"applied" | "refused" | "unconfirmed">;
        supportsNewGuildMobilePush?: true;
    };
    gateway?: { guildCreate?: unknown; guildJoinRequestUpdate?: unknown; };
    ui?: {
        addMenuAction?(options: {
            target: "guild"; label: string; visible(context: GuildMenu): boolean; onPress(context: GuildMenu): void;
        }): () => void;
        toast?(message: string): void;
    };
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

function ownJoinedAt(response: ReadResponse, account: string, guild: string, expected?: number) {
    if (!response.ok) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > maxMembershipBytes) return;
    const member = object(JSON.parse(text));
    if (!member || object(member.user)?.id !== account || (member.guild_id !== undefined && member.guild_id !== guild)
        || (member.pending !== undefined && member.pending !== false) || typeof member.joined_at !== "string"
        || (expected !== undefined && joinedTime(member.joined_at) !== expected)) return;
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
    const mobilePush = discord.supportsNewGuildMobilePush === true;
    const recent = new Map<string, Join>();
    const approvals = new Map<string, number>();
    let offered: Join | undefined;
    let removeAction: (() => void) | undefined;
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

    function reset(keepJoins = false) {
        generation++;
        epoch = now();
        offered = undefined;
        approvals.clear();
        const previous = selected;
        selected = active ? (expectedAccount === undefined ? currentAccount() : expectedAccount ?? undefined) : undefined;
        if (!keepJoins || previous !== selected) recent.clear();
    }

    function onChange() {
        // Keep recent memberships available for a fresh menu after editing a preference.
        reset(settings.newGuildSettingsEnabled === true);
    }

    const toggle = (title: string, value: boolean): Switch => ({ type: "switch", title, default: value, onChange });
    const settings = host.settings.define({
        newGuildSettingsEnabled: toggle("Appliquer mes notifications aux nouveaux serveurs", defaults.enabled === true),
        newGuildSettingsMute: toggle("Mettre le serveur en sourdine", defaults.guild !== false),
        newGuildSettingsEveryone: toggle("Masquer les mentions @everyone et @here", defaults.everyone !== false),
        newGuildSettingsRoles: toggle("Masquer les mentions de rôle", defaults.role !== false),
        newGuildSettingsHighlights: toggle("Masquer les messages à la une", defaults.highlights !== false),
        newGuildSettingsEvents: toggle("Mettre les événements en sourdine", defaults.events !== false),
        ...(mobilePush && { newGuildSettingsMobilePush: toggle("Couper les notifications sur mobile", defaults.mobilePush !== false) }),
        newGuildSettingsMessages: {
            type: "select", title: "Notifications de messages", options: levelOptions,
            default: Object.hasOwn(levels, String(defaults.messages)) ? String(defaults.messages) : "3",
            onChange
        }
    });

    function enabledAccount() {
        const account = currentAccount();
        if (selected === undefined && expectedAccount === undefined) selected = account;
        if (!active || settings.newGuildSettingsEnabled !== true || !account || account !== selected || pending >= maxPending) return;
        return account;
    }

    function startJoin(account: string, candidate: { guild: string; joined: number; }, proof?: string) {
        const observed = now();
        if (candidate.joined < epoch || candidate.joined > observed || observed - candidate.joined > recentJoinMs) return;
        for (const [id, join] of recent) {
            if (observed - join.joined > recentJoinMs) recent.delete(id);
        }
        const previous = recent.get(candidate.guild);
        if (previous ? previous.joined >= candidate.joined : recent.size >= maxTracked) return;
        const join: Join = { ...candidate, account, canReapply: false };
        recent.set(join.guild, join);
        void applyPreferences(join, false, proof);
    }

    function applyOnJoin(event: unknown) {
        const account = enabledAccount();
        if (!account) return;
        const candidate = joinCandidate(event, account);
        if (candidate) startJoin(account, candidate);
    }

    // An approved application may arrive without a fresh GUILD_CREATE. The request's
    // creation time is not the join time. Only use the foreground member's joined_at.
    async function applyOnApproval(event: unknown) {
        const account = enabledAccount();
        const payload = object(event);
        const request = object(payload?.request);
        const guild = payload?.guild_id;
        if (!account || !isSnowflake(guild) || payload?.status !== "APPROVED" || request?.user_id !== account
            || (request.guild_id !== undefined && request.guild_id !== guild) || approvals.has(guild)) return;
        const previous = recent.get(guild);
        if (previous && current(previous)) return;
        const expected = generation;
        const valid = () => generation === expected && selected === account && currentAccount() === account
            && active && settings.newGuildSettingsEnabled === true;
        approvals.set(guild, expected);
        pending++;
        let proof: string | undefined;
        try {
            const member = await read(account, "/users/@me/guilds/" + guild + "/member");
            if (valid()) proof = ownJoinedAt(member, account, guild);
        } catch { return; }
        finally {
            pending--;
            if (approvals.get(guild) === expected) approvals.delete(guild);
        }
        const joined = joinedTime(proof);
        if (joined !== undefined && valid()) startJoin(account, { guild, joined }, proof);
    }

    function current(join: Join) {
        const elapsed = now() - join.joined;
        return active && settings.newGuildSettingsEnabled === true && recent.get(join.guild) === join
            && selected === join.account && currentAccount() === join.account && elapsed >= 0 && elapsed <= recentJoinMs;
    }

    async function applyPreferences(join: Join, manual: boolean, proof?: string) {
        if (pending >= maxPending || !current(join)) return;
        const { account, guild, joined } = join;
        const expected = generation;
        const stillCurrent = () => expected === generation && current(join);
        const notice = (message: string) => {
            if (manual && stillCurrent()) {
                try { host.ui?.toast?.(message); } catch { }
            }
        };
        const unavailable = "Impossible de vérifier ton adhésion récente à ce serveur.";
        const uncertain = "Discord n’a pas confirmé la modification. Vérifie les notifications du serveur.";
        let submitted = false;
        join.canReapply = false;
        pending++;
        try {
            if (!proof) {
                const member = await read(account, "/users/@me/guilds/" + guild + "/member");
                if (!stillCurrent()) return;
                proof = ownJoinedAt(member, account, guild, joined);
            }
            if (!proof || !stillCurrent()) return notice(unavailable);
            const level = settings.newGuildSettingsMessages;
            // A thrown or unconfirmed write may already have reached Discord. Do not offer a replay.
            submitted = true;
            const result = await apply(account, guild, proof, {
                muted: settings.newGuildSettingsMute,
                suppressEveryone: settings.newGuildSettingsEveryone,
                suppressRoles: settings.newGuildSettingsRoles,
                suppressHighlights: settings.newGuildSettingsHighlights,
                muteScheduledEvents: settings.newGuildSettingsEvents,
                ...(mobilePush && typeof settings.newGuildSettingsMobilePush === "boolean" && { muteMobilePush: settings.newGuildSettingsMobilePush }),
                ...(Object.hasOwn(levels, level) && { messageNotifications: levels[level] })
            });
            join.canReapply = result === "applied" || result === "refused";
            notice(!join.canReapply ? uncertain : result === "applied"
                ? "Préférences de notification appliquées au serveur." : "Discord a refusé la modification des notifications.");
        } catch {
            notice(submitted ? uncertain : unavailable);
        } finally {
            pending--;
        }
    }

    function menuJoin(context: GuildMenu) {
        if (context.target !== "guild" || !isSnowflake(context.id) || pending >= maxPending
            || (context.guildId != null && context.guildId !== context.id)) return;
        const join = recent.get(context.id);
        if (join?.canReapply && context.currentUserId === join.account && current(join)) return join;
    }

    reset();
    try {
        removeAction = host.ui?.addMenuAction?.({
            target: "guild", label: "Appliquer mes préférences de notification",
            visible(context) {
                offered = menuJoin(context);
                return offered !== undefined;
            },
            onPress(context) {
                const join = offered;
                offered = undefined;
                if (join && join === menuJoin(context)) void applyPreferences(join, true);
            }
        });
    } catch { }
    host.onAccountSwitch(account => { expectedAccount = account; reset(); });
    host.onUnload(() => {
        active = false;
        reset();
        try { removeAction?.(); } catch { }
    });
    host.on(gateway.guildCreate, applyOnJoin);
    if (gateway.guildJoinRequestUpdate != null) {
        try { host.on(gateway.guildJoinRequestUpdate, event => { void applyOnApproval(event); }); } catch { }
    }
    return {
        title: "Notifications des nouveaux serveurs",
        description: "Applique tes préférences de notification quand tu rejoins un serveur."
            + (removeAction ? " Tu peux les réappliquer depuis son menu pendant deux minutes." : ""),
        enabledSetting: "newGuildSettingsEnabled" as const
    };
}
