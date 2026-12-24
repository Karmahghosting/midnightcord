/*
 * Midnightcord port of DontRoundMyTimestamps by Lexi.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { visibleExpressionSegments } from "./visible-expression-markup.mts";

type Row = {
    id?: string; channel_id?: string; content?: string; flags?: number; type?: number;
    hidden?: boolean; deleted?: boolean; deleted_at?: unknown; redacted?: boolean; ephemeral?: boolean;
};
type Handle = { (): void; update?(): void; };
interface Host {
    ui: { addMessageAccessory?(options: {
        placement: "content";
        render(context: { messageId: string; channelId?: string; message?: Row; }): { text: string; } | null;
    }): Handle; };
    settings: { define(schema: { dontRoundMyTimestampsEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly dontRoundMyTimestampsEnabled: boolean; }; };
    onUnload?(cleanup: () => void): void;
    sleep?(delay: number): Promise<void>;
}

// Count completed calendar months in UTC, including short months and leap days.
function monthsBetween(start: Date, end: Date) {
    const year = end.getUTCFullYear(), month = end.getUTCMonth();
    const months = (year - start.getUTCFullYear()) * 12 + month - start.getUTCMonth();
    const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const anniversary = new Date(start);
    anniversary.setUTCFullYear(year, month, Math.min(last, start.getUTCDate()));
    return anniversary > end ? months - 1 : months;
}

function relative(time: number, now: number) {
    const distance = Math.abs(time - now);
    const minutes = Math.floor(distance / 60_000);
    if (!minutes) return time > now ? "Dans moins d’une minute" : "À l’instant";
    const months = minutes >= 28 * 1440 ? monthsBetween(new Date(Math.min(time, now)), new Date(Math.max(time, now))) : 0;
    const [amount, unit] = months >= 12 ? [Math.floor(months / 12), "an"] as const
        : months > 0 ? [months, "mois"] as const
        : minutes >= 1440 ? [Math.floor(minutes / 1440), "jour"] as const
        : minutes >= 60 ? [Math.floor(minutes / 60), "heure"] as const
        : [minutes, "minute"] as const;
    return (time > now ? "Dans " : "Il y a ") + amount + " " + unit + (amount > 1 && unit !== "mois" ? "s" : "");
}

export function registerDontRoundMyTimestamps(host: Host, defaults: { enabled?: boolean; } = {}, now = Date.now) {
    if (typeof host.ui.addMessageAccessory !== "function" || !host.onUnload || !host.sleep) return;
    let active = true;
    let waiting = false;
    let handle: Handle | undefined;
    function refresh() { if (active) handle?.update?.(); }
    const settings = host.settings.define({
        dontRoundMyTimestampsEnabled: {
            type: "switch", title: "Afficher les durées écoulées sans arrondi supérieur",
            default: defaults.enabled === true, onChange: refresh
        }
    });
    function tick() {
        if (waiting || !host.sleep) return;
        waiting = true;
        // Only visible tags schedule work. All rows share a single pending refresh.
        void host.sleep(60_000).then(() => {
            waiting = false;
            if (active && settings.dontRoundMyTimestampsEnabled === true) refresh();
        }, () => { waiting = false; });
    }
    handle = host.ui.addMessageAccessory({
        placement: "content",
        render({ message, messageId, channelId }) {
            if (!active || settings.dontRoundMyTimestampsEnabled !== true || !isSnowflake(messageId)
                || !isSnowflake(channelId) || message?.id !== messageId || message.channel_id !== channelId
                || message.deleted || message.hidden || message.redacted || message.ephemeral || message.deleted_at != null
                || (message.type != null && message.type !== 0 && message.type !== 19)
                || (message.flags != null && (!Number.isInteger(message.flags) || message.flags < 0
                    || message.flags > 0xffffffff || (message.flags & nonVisibleLogMessageFlags) !== 0))) return null;
            const text = message.content;
            if (typeof text !== "string" || text.length > 4000 || !text.includes(":R>")) return null;
            const tags = new Set<number>();
            visible: for (const segment of visibleExpressionSegments(text)) {
                for (const match of segment.matchAll(/<t:(\d{1,12}):R>/g)) {
                    const time = Number(match[1]) * 1000;
                    if (time <= 253402300799000) tags.add(time);
                    if (tags.size === 3) break visible;
                }
            }
            if (!tags.size) return null;
            const at = now();
            tick();
            return { text: Array.from(tags, time => relative(time, at)).join(" · ") };
        }
    });
    host.onUnload(() => { active = false; handle?.(); handle = undefined; });
    return {
        title: "DontRoundMyTimestamps",
        description: "Indique sous le message la durée des balises relatives Discord en unités complètes.",
        refresh
    };
}
