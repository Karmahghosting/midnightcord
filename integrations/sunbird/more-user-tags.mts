/*
 * Midnightcord port of the MoreUserTags chat webhook tag.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

interface MessageContext {
    messageId: string;
    message?: {
        id: string;
        type?: number;
        flags?: number;
        author?: { id: string; };
        webhook_id?: string;
        application_id?: string | null;
        interaction_metadata?: unknown;
        message_reference?: object | null;
    };
}
interface Remover { (): void; update?(messageId?: string): void; }
interface Setting<Type extends "switch" | "text"> {
    type: Type;
    title: string;
    default: Type extends "switch" ? boolean : string;
    onChange(): void;
}
interface Host {
    settings: {
        define(schema: {
            moreUserTagsEnabled: Setting<"switch">;
            moreUserTagsShowWebhookTagFully: Setting<"switch">;
            moreUserTagsWebhookShowInChat: Setting<"switch">;
            moreUserTagsWebhookText: Setting<"text">;
        }): {
            readonly moreUserTagsEnabled: boolean;
            readonly moreUserTagsShowWebhookTagFully: boolean;
            readonly moreUserTagsWebhookShowInChat: boolean;
            readonly moreUserTagsWebhookText: string;
        };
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
interface Preferences {
    enabled?: boolean;
    showWebhookTagFully?: boolean;
    tagSettings?: { WEBHOOK?: { showInChat?: boolean; text?: string; }; };
}

const defaultLabel = "Webhook";
const isCrosspost = 1 << 1;

function webhookLabel(value: unknown) {
    if (typeof value !== "string" || value.length > 32 || /[\p{C}]/u.test(value)) return defaultLabel;
    return value.trim() || defaultLabel;
}

function isWebhookMessage({ message, messageId }: MessageContext, includeFollowed: boolean) {
    if (!isSnowflake(messageId) || message?.id !== messageId || !isSnowflake(message.webhook_id)
        || message.author?.id !== message.webhook_id || message.application_id != null || message.interaction_metadata != null) return false;
    const followed = (typeof message.flags === "number" && (message.flags & isCrosspost) !== 0)
        || (message.type === 0 && Boolean(message.message_reference));
    return includeFollowed || !followed;
}

export function registerMoreUserTags(host: Host, preferences: Preferences = {}) {
    if (typeof host.ui.addMessageAccessory !== "function"
        || (host.ui.isNativeDesktopMessageAccessory === true && host.ui.supportsMessageAccessoryHeader !== true)) return;
    let active = true;
    let accessory: Remover | undefined;
    function redraw() {
        if (active) accessory?.update?.();
    }

    const webhook = preferences.tagSettings?.WEBHOOK;
    const settings = host.settings.define({
        moreUserTagsEnabled: {
            type: "switch", title: "Identifier les messages publiés par webhook", default: preferences.enabled === true, onChange: redraw
        },
        moreUserTagsShowWebhookTagFully: {
            type: "switch", title: "Afficher le libellé dans les annonces suivies", default: preferences.showWebhookTagFully === true, onChange: redraw
        },
        moreUserTagsWebhookShowInChat: {
            type: "switch", title: "Afficher le libellé Webhook dans les messages", default: webhook?.showInChat !== false, onChange: redraw
        },
        moreUserTagsWebhookText: {
            type: "text", title: "Texte du libellé Webhook", default: webhookLabel(webhook?.text), onChange: redraw
        }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "header",
        render(context) {
            if (!active || settings.moreUserTagsEnabled !== true || settings.moreUserTagsWebhookShowInChat !== true
                || !isWebhookMessage(context, settings.moreUserTagsShowWebhookTagFully === true)) return null;
            return { text: webhookLabel(settings.moreUserTagsWebhookText) };
        }
    });

    host.onUnload?.(() => {
        active = false;
        const remove = accessory;
        accessory = undefined;
        remove?.();
    });

    return { title: "Libellé Webhook", description: "Identifie les messages publiés par un webhook dans le chat.", refresh: redraw };
}
