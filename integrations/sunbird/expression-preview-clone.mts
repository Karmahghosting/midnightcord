/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

export type GuildEmojiFormat = "png" | "gif";
export type GuildStickerFormat = "png" | "apng" | "gif";
export type GuildExpressionScope = { accountId: string; guildId: string; };
type CreateExpressionFailure =
    | { status: "refused"; reason: "invalid" | "permission" | "rate-limited" | "unavailable" | "stale" | "busy"; }
    | { status: "unconfirmed"; };
export type CreateGuildEmojiResult =
    | { status: "created"; emoji: { id: string; name: string; animated: boolean; }; }
    | CreateExpressionFailure;
export type CreateGuildStickerResult =
    | { status: "created"; sticker: { id: string; name: string; format: GuildStickerFormat; }; }
    | CreateExpressionFailure;
export type StickerMetadata = { name: string; description: string; tags: string; format: GuildStickerFormat; };

export interface GuildExpressionDiscord {
    getForForeground?(account: string, path: string): Promise<{ status: number; text(): string; }>;
    createGuildEmojiForForeground?(
        account: string, guild: string, channel: string, name: string, image: { format: GuildEmojiFormat; bytes: Uint8Array; }
    ): Promise<CreateGuildEmojiResult>;
    createGuildStickerForForeground?(
        account: string, guild: string, channel: string, request: StickerMetadata & { bytes: Uint8Array; remainingMs: number; }
    ): Promise<CreateGuildStickerResult>;
}

export type GuildExpressionAuthority = { guildName: string; proof: string; };

const administrator = 1n << 3n;
const createGuildExpressions = 1n << 43n;
const maxRoles = 512;
const maxResponse = 1_048_576;
const stickerFormatType = { png: 1, apng: 2, gif: 4 };
const hiddenCharacters = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

export function validEmojiName(name: unknown): name is string {
    return typeof name === "string" && /^[A-Za-z0-9_]{2,32}(?![\s\S])/.test(name);
}

function validStickerText(value: unknown, min: number, max: number): value is string {
    return typeof value === "string" && value.length <= max && value.trim().length >= min && !hiddenCharacters.test(value);
}

export function validStickerName(name: unknown): name is string {
    return validStickerText(name, 2, 30);
}

function document(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parseResponse(response: { status: number; text(): string; }, limit = maxResponse) {
    if (response.status !== 200) return;
    const text = response.text();
    if (typeof text === "string" && text.length <= limit) return document(JSON.parse(text));
}

export async function readStickerMetadata(read: NonNullable<GuildExpressionDiscord["getForForeground"]>, account: string,
    sticker: { id: string; name: string; format: GuildStickerFormat; }, current: () => boolean): Promise<StickerMetadata | undefined> {
    if (!isSnowflake(account) || !isSnowflake(sticker.id) || !current()) return;
    const response = await read(account, `/stickers/${sticker.id}`);
    if (!current()) return;
    const data = parseResponse(response, 16 * 1024);
    if (data?.id !== sticker.id || data.name !== sticker.name || !validStickerName(data.name)
        || data.format_type !== stickerFormatType[sticker.format] || (data.type !== 1 && data.type !== 2)
        || (data.available !== undefined && data.available !== true)
        || typeof data.tags !== "string" || hiddenCharacters.test(data.tags)
        || (data.description !== null && (typeof data.description !== "string" || hiddenCharacters.test(data.description)))) return;
    const tags = data.tags.trim();
    const description = data.description?.trim() ?? "";
    if (!validStickerText(tags, 1, 200) || (description !== "" && !validStickerText(description, 2, 100))) return;
    return { name: data.name.trim(), description, tags, format: sticker.format };
}

export async function readGuildExpressionAuthority(
    read: NonNullable<GuildExpressionDiscord["getForForeground"]>, scope: GuildExpressionScope, current: () => boolean
): Promise<GuildExpressionAuthority | undefined> {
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
