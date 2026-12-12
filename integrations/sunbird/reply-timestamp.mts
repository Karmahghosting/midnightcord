/*
 * Midnightcord port of the ReplyTimestamp plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

interface CachedMessage {
    id: string;
    channel_id: string;
    timestamp: string;
}

interface MessageContext {
    messageId: string;
    channelId?: string | null;
    message?: (CachedMessage & {
        type: number;
        message_reference?: { type?: number; message_id?: string; channel_id: string; };
        referenced_message?: CachedMessage | null;
    }) | null;
}

type Remover = (() => void) & { update?(messageId?: string): void; };

interface Host {
    settings: {
        define(schema: {
            replyTimestampEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { replyTimestampEnabled: boolean; };
    };
    ui: {
        isNativeDesktopMessageAccessory?: true;
        supportsMessageAccessoryHeader?: boolean;
        addMessageAccessory?(options: {
            placement: "header";
            render(context: MessageContext): { text: string; markup?: true; } | undefined;
        }): Remover;
    };
    onUnload?(cleanup: () => void): void;
}

const replyType = 19;
const discordEpoch = 1_420_070_400_000;
const isoTimestamp = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/;

function parseTimestamp(value: unknown) {
    const parts = typeof value === "string" && isoTimestamp.exec(value);
    if (!parts) return;
    const [, calendar, clock, fraction = "", zone] = parts;
    const day = new Date(`${calendar}T00:00:00.000Z`);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== calendar) return;
    const time = new Date(`${calendar}T${clock}.${fraction.slice(0, 3).padEnd(3, "0")}${zone}`);
    if (time.getTime() >= discordEpoch) return time;
}

function headerTime(date: Date, sameDay: boolean) {
    const pad = (part: number) => String(part).padStart(2, "0");
    const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (sameDay) return time;
    return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} à ${time}`;
}

export function registerReplyTimestamp(host: Host, defaults: { enabled?: boolean; } = {}) {
    const nativeDesktop = host.ui.isNativeDesktopMessageAccessory === true;
    if (typeof host.ui.addMessageAccessory !== "function" || (nativeDesktop && host.ui.supportsMessageAccessoryHeader !== true)) return;
    let active = true;
    let accessory: Remover | undefined;
    const settings = host.settings.define({
        replyTimestampEnabled: {
            type: "switch",
            title: "Afficher l’heure du message cité dans les réponses",
            default: defaults.enabled === true,
            onChange() { accessory?.update?.(); }
        }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render({ message, messageId, channelId }) {
            if (!active || settings.replyTimestampEnabled !== true || message?.type !== replyType
                || !isSnowflake(messageId) || message.id !== messageId || !isSnowflake(message.channel_id)
                || (channelId != null && channelId !== message.channel_id)) return;
            const { message_reference: reference, referenced_message: original } = message;
            if (!reference || !original || (reference.type !== undefined && reference.type !== 0)
                || !isSnowflake(reference.message_id) || reference.message_id === messageId
                || original.id !== reference.message_id || reference.channel_id !== original.channel_id
                || reference.channel_id !== message.channel_id) return;

            const replyTime = parseTimestamp(message.timestamp);
            const originalTime = parseTimestamp(original.timestamp);
            if (!replyTime || !originalTime || originalTime > replyTime) return;
            const sameDay = originalTime.toDateString() === replyTime.toDateString();
            if (nativeDesktop) return { text: "Message cité · " + headerTime(originalTime, sameDay) };
            const style = sameDay ? "t" : "f";
            return { text: `Message cité · <t:${Math.floor(originalTime.getTime() / 1000)}:${style}>`, markup: true };
        }
    });
    host.onUnload?.(() => {
        active = false;
        accessory?.();
        accessory = undefined;
    });

    return {
        title: "Heure des réponses",
        description: "Affiche l’heure du message cité dans l’en-tête de la réponse quand Sunbird dispose du message d’origine."
    };
}
