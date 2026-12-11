/*
 * Midnightcord port of the ReplyTimestamp plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface CachedMessage {
    id: string;
    channel_id: string;
    timestamp: string;
}

interface MessageContext {
    messageId: string;
    message?: CachedMessage & {
        type: number;
        message_reference?: { type?: number; message_id?: string; channel_id: string; };
        referenced_message?: CachedMessage | null;
    };
}

interface Host {
    settings: {
        define(schema: {
            replyTimestampEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { replyTimestampEnabled: boolean; };
    };
    ui: {
        addMessageAccessory?(options: {
            placement: "header";
            render(context: MessageContext): { text: string; markup: true; } | undefined;
        }): { update?(): void; };
    };
    onUnload?(cleanup: () => void): void;
}

const replyType = 19;
const discordEpoch = 1_420_070_400_000;
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)(?![\s\S])/;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && value.length >= 17 && value.length <= 20
        && value[0] !== "0" && !/\D/.test(value) && (value.length < 20 || value <= "18446744073709551615");
}

function parseTimestamp(value: unknown) {
    if (typeof value !== "string" || !isoTimestamp.test(value)) return;
    const time = new Date(value);
    const datePart = value.slice(0, 10);
    const date = new Date(`${datePart}T00:00:00Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== datePart || !(time.getTime() >= discordEpoch)) return;
    return time;
}

export function registerReplyTimestamp(host: Host, defaults: { enabled?: boolean; } = {}) {
    if (typeof host.ui.addMessageAccessory !== "function") return;
    let active = true;
    let accessory: { update?(): void; } | undefined;
    host.onUnload?.(() => { active = false; });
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
        render({ message, messageId }) {
            if (!active || settings.replyTimestampEnabled !== true || message?.type !== replyType
                || !isSnowflake(messageId) || message.id !== messageId || !isSnowflake(message.channel_id)) return;
            const { message_reference: reference, referenced_message: original } = message;
            if (!reference || !original || (reference.type !== undefined && reference.type !== 0)
                || !isSnowflake(reference.message_id) || reference.message_id === messageId
                || original.id !== reference.message_id || reference.channel_id !== original.channel_id
                || reference.channel_id !== message.channel_id) return;

            const replyTime = parseTimestamp(message.timestamp);
            const originalTime = parseTimestamp(original.timestamp);
            if (!replyTime || !originalTime || originalTime > replyTime) return;
            const style = originalTime.toDateString() === replyTime.toDateString() ? "t" : "f";
            return { text: `Message cité · <t:${Math.floor(originalTime.getTime() / 1000)}:${style}>`, markup: true };
        }
    });

    return {
        title: "Heure des réponses",
        description: "Affiche l’heure du message cité dans l’en-tête de la réponse quand Sunbird dispose du message d’origine."
    };
}
