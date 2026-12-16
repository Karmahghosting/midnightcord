/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

interface Context { currentUserId?: string | null; channelId?: string | null; }
interface Ui { currentPlace?(): Context; }
interface Host { ui: Ui; discord?: { foregroundUser?(): string | null; }; }

/** Separate the selected desktop account from the potentially stale Discord cache. */
export function sunbirdAccountLocation({ discord, ui }: Host): Ui {
    if (typeof discord?.foregroundUser !== "function") return ui;
    const foregroundUser = discord.foregroundUser.bind(discord);
    return {
        currentPlace() {
            try {
                const currentUserId = foregroundUser();
                if (!isSnowflake(currentUserId)) return { currentUserId: null };
                const place = ui.currentPlace?.();
                const channelId = place?.currentUserId === currentUserId && isSnowflake(place.channelId) ? place.channelId : null;
                if (place && foregroundUser() !== currentUserId) return { currentUserId: null };
                return { currentUserId, channelId };
            } catch { return { currentUserId: null }; }
        }
    };
}

export function allowsForegroundPatch(discord: { canPatchForForeground?(path: string): boolean; } | undefined, path: string) {
    if (!discord) return false;
    try {
        return typeof discord.canPatchForForeground !== "function" || discord.canPatchForForeground(path) === true;
    } catch { return false; }
}

/** Desktop command contexts can omit the account even with a signed-in window. */
export function resolveSunbirdCommandAccount(ui: Ui, context: Context): string | null {
    if (typeof ui.currentPlace !== "function") return isSnowflake(context.currentUserId) ? context.currentUserId : null;
    try {
        const place = ui.currentPlace();
        const account = place?.currentUserId;
        if (!isSnowflake(account) || (context.currentUserId != null && context.currentUserId !== account)
            || (context.channelId != null && (!isSnowflake(context.channelId) || place.channelId !== context.channelId))) return null;
        return account;
    } catch { return null; }
}
