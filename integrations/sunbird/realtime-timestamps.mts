/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

interface MessageContext {
    messageId: string;
    channelId?: string | null;
    message?: { id: string; channel_id: string; timestamp: string; } | null;
}
interface Remover { (): void; update?(messageId?: string): void; }
interface Host {
    settings: {
        define(schema: {
            realtimeTimestampsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
            realtimeTimestampsFormat: {
                type: "select"; title: string; default: string; options: { value: string; label: string; }[]; onChange(): void;
            };
        }): { readonly realtimeTimestampsEnabled: boolean; readonly realtimeTimestampsFormat: string; };
    };
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        addMessageAccessory?(options: {
            placement: "header";
            render(context: MessageContext): { text: string; } | null;
        }): Remover;
    };
    onUnload?(cleanup: () => void): void;
}

const formats = [
    { value: "HH:mm:ss", label: "15:34:21" },
    { value: "HH:mm:ss.SSS", label: "15:34:21.123" },
    { value: "h:mm:ss A", label: "3:34:21 PM" },
    { value: "h:mm:ss.SSS A", label: "3:34:21.123 PM" }
];
const discordEpoch = 1_420_070_400_000;
const timestampPattern = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function supportedFormat(value: unknown) {
    return formats.find(format => format.value === value)?.value ?? formats[0].value;
}

function parseTimestamp(value: unknown) {
    if (typeof value !== "string") return;
    const match = timestampPattern.exec(value);
    if (!match || match[0].length !== value.length) return;
    const [, date, clock, fraction = "", zone] = match;
    const day = new Date(`${date}T00:00:00.000Z`);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return;
    // The cache can carry sub-millisecond precision. Keep the emitted clock to exactly three decimal places.
    const milliseconds = fraction.slice(0, 3).padEnd(3, "0");
    const timestamp = new Date(`${date}T${clock}.${milliseconds}${zone}`);
    return timestamp.getTime() >= discordEpoch ? timestamp : undefined;
}

function clockText(date: Date, format: string) {
    const pad = (value: number) => String(value).padStart(2, "0");
    const hours = date.getHours();
    const hour12 = format.endsWith(" A");
    const hour = hour12 ? String(hours % 12 || 12) : pad(hours);
    const time = [hour, pad(date.getMinutes()), pad(date.getSeconds())].join(":");
    const milliseconds = format.includes(".SSS") ? "." + String(date.getMilliseconds()).padStart(3, "0") : "";
    return time + milliseconds + (hour12 ? (hours < 12 ? " AM" : " PM") : "");
}

export function registerRealtimeTimestamps(host: Host, preferences: { enabled?: boolean; format?: string; } = {}) {
    const nativeDesktop = host.ui.isNativeDesktopMessageAccessory === true;
    if (typeof host.ui.addMessageAccessory !== "function" || (nativeDesktop && host.ui.supportsMessageAccessoryHeader !== true)) return;
    let active = true;
    let accessory: Remover | undefined;
    function redraw() {
        if (active) accessory?.update?.();
    }

    const settings = host.settings.define({
        realtimeTimestampsEnabled: {
            type: "switch", title: "Afficher l’heure précise des messages", default: preferences.enabled === true, onChange: redraw
        },
        realtimeTimestampsFormat: {
            type: "select", title: "Format de l’heure précise", default: supportedFormat(preferences.format), options: formats, onChange: redraw
        }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ message, messageId, channelId }) {
            if (!active || settings.realtimeTimestampsEnabled !== true || !isSnowflake(messageId)
                || message?.id !== messageId || !isSnowflake(message.channel_id)
                || (channelId != null && channelId !== message.channel_id)) return null;
            const timestamp = parseTimestamp(message.timestamp);
            return timestamp ? { text: clockText(timestamp, supportedFormat(settings.realtimeTimestampsFormat)) } : null;
        }
    });
    host.onUnload?.(() => {
        active = false;
        accessory?.();
        accessory = undefined;
    });

    return {
        title: "Heure précise des messages",
        description: "Ajoute l’heure exacte à côté de l’horodatage des messages, avec secondes ou millisecondes.",
        refresh: redraw
    };
}
