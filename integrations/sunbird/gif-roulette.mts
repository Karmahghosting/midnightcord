/*
 * Midnightcord port of the MoreCommands GIF roulette.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
    maxSunbirdNativeFavoriteRows, readSunbirdNativeGifRows, sunbirdNativeGifReader, type SunbirdGifReadHost
} from "./gif-teams-native-favorites.mts";
import { logCacheKey, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { verifiedReplyChannel, type QuickReplyScope } from "./quick-reply-cache.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
export type RouletteScope = QuickReplyScope;

interface Host {
    platform?: string;
    discord?: SunbirdGifReadHost;
    stores?: MessageLogStores;
    ui?: { currentPlace?(): Place; };
}

// The Classic command is disabled in the Midnightcord and Vencord support guilds.
const excludedGuilds = new Set(["1173279886065029291", "1015060230222131221"]);
const verifyChannel = verifiedReplyChannel + "\nSELECT 1 AS verified FROM scope LIMIT 1;";

export function createGifRoulette(host: Host, random: () => number) {
    const { discord, stores, ui } = host;
    const nativeReader = sunbirdNativeGifReader(discord);
    if ((host.platform !== undefined && host.platform !== "windows") || typeof ui?.currentPlace !== "function"
        || !nativeReader || typeof stores?.sql !== "function") return;
    const reader = nativeReader;
    const currentPlace = ui.currentPlace.bind(ui);
    const foregroundUser = typeof discord?.foregroundUser === "function" ? discord.foregroundUser.bind(discord) : undefined;
    const sql = stores.sql.bind(stores);

    function scope(accountId: string): RouletteScope | undefined {
        try {
            const { currentUserId, channelId, guildId } = currentPlace();
            if (isSnowflake(accountId) && currentUserId === accountId && isSnowflake(channelId)
                && (!foregroundUser || foregroundUser() === accountId)
                && (guildId == null || (isSnowflake(guildId) && !excludedGuilds.has(guildId)))) {
                return { accountId, channelId, guildId: guildId ?? null };
            }
        } catch { }
    }

    function stillInPlace(expected: RouletteScope) {
        const current = scope(expected.accountId);
        return current?.channelId === expected.channelId && current.guildId === expected.guildId;
    }

    async function draw(expected: RouletteScope, pageIsCurrent: () => boolean) {
        const valid = () => pageIsCurrent() && stillInPlace(expected);
        if (!valid()) return;
        const { accountId, channelId, guildId } = expected;
        const rows = await sql<{ verified: unknown; }>(verifyChannel, accountId,
            logCacheKey(guildId ?? "0", channelId), channelId, guildId ?? "");
        if (!valid()) return;
        if (rows.length !== 1 || rows[0].verified !== 1) return { error: "Impossible de vérifier le salon actif." };
        const favorites = await readSunbirdNativeGifRows(reader, accountId, valid, maxSunbirdNativeFavoriteRows);
        if (!valid()) return;
        if (!favorites) return { error: "Impossible de lire les GIF du compte actif." };
        if (!favorites.gifs.length) return { error: "Ce compte n’a aucun GIF favori." };
        const roll = random();
        if (typeof roll !== "number" || !Number.isFinite(roll) || roll < 0 || roll >= 1) return { error: "Impossible de tirer un GIF." };
        return { url: favorites.gifs[Math.floor(roll * favorites.gifs.length)].url };
    }

    return { scope, stillInPlace, draw };
}

export type GifRoulette = NonNullable<ReturnType<typeof createGifRoulette>>;
