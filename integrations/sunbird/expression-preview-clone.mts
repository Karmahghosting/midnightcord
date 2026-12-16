/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

export type GuildEmojiFormat = "png" | "gif";
export type GuildEmojiScope = { accountId: string; guildId: string; };
export type CreateGuildEmojiResult =
    | { status: "created"; emoji: { id: string; name: string; animated: boolean; }; }
    | { status: "refused"; reason: "invalid" | "permission" | "rate-limited" | "unavailable" | "stale" | "busy"; }
    | { status: "unconfirmed"; };

export interface GuildEmojiDiscord {
    getForForeground?(account: string, path: string): Promise<{ status: number; text(): string; }>;
    createGuildEmojiForForeground?(
        account: string, guild: string, channel: string, name: string, image: { format: GuildEmojiFormat; bytes: Uint8Array; }
    ): Promise<CreateGuildEmojiResult>;
}

export type GuildEmojiAuthority = { guildName: string; proof: string; };

const administrator = 1n << 3n;
const createGuildExpressions = 1n << 43n;
const maxRoles = 512;
const maxResponse = 1_048_576;

export function validEmojiName(name: unknown): name is string {
    return typeof name === "string" && /^[A-Za-z0-9_]{2,32}(?![\s\S])/.test(name);
}

function document(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parseResponse(response: { status: number; text(): string; }) {
    if (response.status !== 200) return;
    const text = response.text();
    if (typeof text === "string" && text.length <= maxResponse) return document(JSON.parse(text));
}

export async function readGuildEmojiAuthority(
    read: NonNullable<GuildEmojiDiscord["getForForeground"]>, scope: GuildEmojiScope, current: () => boolean
): Promise<GuildEmojiAuthority | undefined> {
    const { accountId, guildId } = scope;
    if (!isSnowflake(accountId) || !isSnowflake(guildId) || !current()) return;
    const memberResponse = await read(accountId, `/users/@me/guilds/${guildId}/member`);
    if (!current()) return;
    const member = parseResponse(memberResponse);
    if (!member || document(member.user)?.id !== accountId || (member.guild_id !== undefined && member.guild_id !== guildId)
        || (member.pending !== undefined && member.pending !== false)
        || !Array.isArray(member.roles) || member.roles.length > maxRoles || !member.roles.every(isSnowflake)) return;
    if (member.communication_disabled_until != null) {
        const timeout = typeof member.communication_disabled_until === "string" ? Date.parse(member.communication_disabled_until) : NaN;
        if (!Number.isFinite(timeout) || timeout > Date.now()) return;
    }

    const assigned = new Set<string>(member.roles);
    if (assigned.size !== member.roles.length || assigned.has(guildId)) return;
    const response = await read(accountId, `/guilds/${guildId}`);
    if (!current()) return;
    const guild = parseResponse(response);
    if (guild?.id !== guildId || !isSnowflake(guild.owner_id) || (guild.unavailable !== undefined && guild.unavailable !== false)
        || !Array.isArray(guild.roles) || guild.roles.length > maxRoles) return;
    if (typeof guild.name !== "string" || guild.name.length > 128) return;
    const guildName = guild.name.replace(/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/gu, "").trim();
    if (!guildName) return;

    const roles = new Map<string, string>();
    for (const raw of guild.roles) {
        const role = document(raw);
        if (!role || !isSnowflake(role.id) || roles.has(role.id)
            || typeof role.permissions !== "string" || !/^(?:0|[1-9]\d{0,31})(?![\s\S])/.test(role.permissions)) return;
        roles.set(role.id, role.permissions);
    }

    const authority: [string, string][] = [];
    let permissions = 0n;
    for (const id of [guildId, ...[...assigned].sort()]) {
        const role = roles.get(id);
        if (role === undefined) return;
        authority.push([id, role]);
        permissions |= BigInt(role);
    }
    if (guild.owner_id !== accountId && (permissions & (administrator | createGuildExpressions)) === 0n) return;
    return { guildName, proof: JSON.stringify([guild.owner_id, ...authority]) };
}
