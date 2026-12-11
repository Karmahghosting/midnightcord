/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface MessageLinkContext {
    messageId: string;
    message?: {
        id: string;
        channel_id: string;
        guild_id?: string;
        channel_type?: number;
    };
}

interface Host {
    settings: {
        define(schema: { normalizeMessageLinksEnabled: { type: "switch"; title: string; default: boolean; }; }): { normalizeMessageLinksEnabled: boolean; };
    };
    ui: {
        addMessageAction(action: {
            label: string;
            visible(context: MessageLinkContext): boolean;
            onPress(context: MessageLinkContext): void;
        }): void;
        copy(text: string): void;
        toast?(text: string): void;
    };
}

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && value.length >= 17 && value.length <= 20 && !/\D/.test(value);
}

function canonicalMessageLink({ messageId, message }: MessageLinkContext) {
    if (!message || message.id !== messageId || !isSnowflake(messageId) || !isSnowflake(message.channel_id)) return;

    const privateChannel = message.guild_id === undefined && (message.channel_type === 1 || message.channel_type === 3);
    const location = privateChannel ? "@me" : message.guild_id;
    if (!privateChannel && !isSnowflake(location)) return;

    return `https://discord.com/channels/${location}/${message.channel_id}/${messageId}`;
}

export function registerNormalizeMessageLinks(host: Host, defaults: { enabled?: boolean; } = {}) {
    const settings = host.settings.define({
        normalizeMessageLinksEnabled: {
            type: "switch",
            title: "Ajouter « Copier le lien canonique » au menu des messages",
            default: defaults.enabled === true
        }
    });

    host.ui.addMessageAction({
        label: "Copier le lien canonique",
        visible: context => settings.normalizeMessageLinksEnabled && Boolean(canonicalMessageLink(context)),
        onPress(context) {
            if (!settings.normalizeMessageLinksEnabled) return;
            const link = canonicalMessageLink(context);
            if (!link) return;
            host.ui.copy(link);
            host.ui.toast?.("Lien du message copié.");
        }
    });

    return {
        title: "Liens de messages",
        description: "Copie un lien discord.com depuis le menu du message lorsque sa conversation est identifiée."
    };
}
