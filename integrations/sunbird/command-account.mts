/* SPDX-License-Identifier: GPL-3.0-or-later */

import { isSnowflake } from "./portable-settings.mjs";

interface Context { currentUserId?: string | null; channelId?: string | null; }
interface Ui { currentPlace?(): Context; }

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
