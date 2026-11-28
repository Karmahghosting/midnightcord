/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2026 Midnightcord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const DISCORD_DESKTOP_ORIGINS = new Set([
    "https://discord.com",
    "https://discordapp.com",
    "https://canary.discord.com",
    "https://ptb.discord.com"
]);
const DISCORD_WINDOW_PREFIX = "DISCORD_";

export function isDiscordNativePopout(openerUrl: string, targetUrl: string, frameName: string): boolean {
    if (!frameName?.startsWith(DISCORD_WINDOW_PREFIX) || frameName === DISCORD_WINDOW_PREFIX || /overlay/i.test(frameName)) return false;

    try {
        const opener = new URL(openerUrl);
        const target = new URL(targetUrl);
        return DISCORD_DESKTOP_ORIGINS.has(opener.origin)
            && target.origin === opener.origin
            && target.pathname === "/popout"
            && !opener.username && !opener.password
            && !target.username && !target.password;
    } catch {
        return false;
    }
}
