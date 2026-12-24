/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

export type ServerEmoji = { id: string; name: string; animated: boolean; };
export type GuildMenu = { target: string; id: string; guildId?: string; currentUserId: string | null; };
export type GuildAction = {
    target: "guild"; label: string; visible(context: GuildMenu): boolean; onPress(context: GuildMenu): void;
};
export type ServerEmojiReader = (owner: string, path: string) => Promise<{ status: number; text(): string; }>;

export function selectedGuild(context: GuildMenu, owner: string) {
    if (context.target === "guild" && context.currentUserId === owner && isSnowflake(owner) && isSnowflake(context.id)
        && (context.guildId == null || context.guildId === context.id)) return context.id;
}

export async function serverEmojis(read: ServerEmojiReader, owner: string, guild: string, current: () => boolean) {
    if (!isSnowflake(owner) || !isSnowflake(guild) || !current()) return;
    const response = await read(owner, `/guilds/${guild}/emojis`);
    if (!current() || response.status !== 200) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > 1_048_576) return;
    const rows: unknown = JSON.parse(text);
    if (!Array.isArray(rows) || rows.length > 1024) return;
    const items: ServerEmoji[] = [];
    const ids = new Set<string>();
    for (const row of rows) {
        if (!row || typeof row !== "object" || !isSnowflake(row.id) || ids.has(row.id)) return;
        ids.add(row.id);
        if ((row.guild_id != null && row.guild_id !== guild) || (row.available != null && row.available !== true)
            || typeof row.name !== "string" || !/^[a-z0-9_]{2,32}(?![\s\S])/i.test(row.name)
            || (row.animated !== undefined && typeof row.animated !== "boolean")) continue;
        items.push({ id: row.id, name: row.name, animated: row.animated === true });
    }
    return items.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}
