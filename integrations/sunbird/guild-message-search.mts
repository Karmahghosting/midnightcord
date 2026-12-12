/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mjs";

type Scope = { guild: string; channel: string; };
type Response = { readonly ok: boolean; readonly status: number; text(): string; };
export type GuildSearchResult = { kind: "found"; id: string; } | { kind: "empty" | "indexing" | "unavailable"; };

const maxResponse = 256 * 1024;

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function guildAuthorMessagePath({ guild, channel }: Scope, author: string, order: "asc" | "desc") {
    return `/guilds/${guild}/messages/search?channel_id=${channel}&author_id=${author}&sort_by=timestamp&sort_order=${order}&limit=1`;
}

export function decodeGuildAuthorMessage(response: Response, scope: Scope, author: string): GuildSearchResult {
    if (response.status === 202) return { kind: "indexing" };
    if (response.status !== 200 || response.ok !== true) return { kind: "unavailable" };
    try {
        const text = response.text();
        if (typeof text !== "string" || text.length > maxResponse) return { kind: "unavailable" };
        const body = object(JSON.parse(text));
        if (body?.doing_deep_historical_index === true) return { kind: "indexing" };
        const groups = body?.messages;
        if (Array.isArray(groups) && !groups.length) return { kind: "empty" };
        const message = Array.isArray(groups) && groups.length === 1 && Array.isArray(groups[0]) && groups[0].length === 1
            ? object(groups[0][0]) : undefined;
        const messageAuthor = object(message?.author);
        if (isSnowflake(message?.id) && message.channel_id === scope.channel
            && (message.guild_id == null || message.guild_id === scope.guild) && messageAuthor?.id === author
            && messageAuthor.system !== true && message.webhook_id == null
            && (message.type === undefined || message.type === 0 || message.type === 19)
            && (message.flags === undefined || (typeof message.flags === "number" && hasVisibleMessageFlags(message.flags)))
            && message.deleted !== true && message.redacted !== true && message.deleted_at == null && message.ephemeral !== true) {
            return { kind: "found", id: message.id };
        }
    } catch { }
    return { kind: "unavailable" };
}
