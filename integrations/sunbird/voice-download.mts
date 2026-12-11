/*
 * Midnightcord port of the VoiceDownload plugin.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface MessageContext {
    messageId: string;
    currentUserId: string | null;
    message?: {
        id: string;
        channel_id: string;
        flags?: number;
        attachments?: {
            id: string;
            filename: string;
            url: string;
            content_type?: string;
            ephemeral?: boolean;
        }[];
    };
}

interface Host {
    settings: {
        define(schema: {
            voiceDownloadEnabled: { type: "switch"; title: string; default: boolean; };
        }): { readonly voiceDownloadEnabled: boolean; };
    };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (userId: string) => void): void;
}

const voiceMessageFlag = 1 << 13;
const ephemeralFlag = 1 << 6;
const cdnAttachment = /^https:\/\/cdn\.discordapp\.com\/attachments\/([1-9]\d{16,19})\/([1-9]\d{16,19})\/([A-Za-z0-9_.-]{1,128})(?:\?([A-Za-z0-9&=]+))?(?![\s\S])/;
const audioFilename = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:ogg|opus|webm|weba|mp3|m4a|wav)(?![\s\S])/i;
const audioType = /^audio\/[a-z0-9+.-]+(?:\s*;|$)/i;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}(?![\s\S])/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function isSignedQuery(query: string) {
    const fields = query.split("&");
    return fields.length === 3 && fields.some(field => /^ex=[\da-f]{1,16}$/i.test(field))
        && fields.some(field => /^is=[\da-f]{1,16}$/i.test(field)) && fields.some(field => /^hm=[\da-f]{64}$/i.test(field));
}

function voiceAttachment({ messageId, message }: MessageContext) {
    if (!isSnowflake(messageId) || message?.id !== messageId || !isSnowflake(message.channel_id)
        || typeof message.flags !== "number" || !Number.isInteger(message.flags)
        || !(message.flags & voiceMessageFlag) || message.flags & ephemeralFlag
        || !Array.isArray(message.attachments) || message.attachments.length !== 1) return;
    const [file] = message.attachments;
    if (!file || file.ephemeral || !isSnowflake(file.id)
        || (file.content_type !== undefined && !audioType.test(file.content_type))
        || typeof file.url !== "string" || file.url.length > 512) return;
    const address = cdnAttachment.exec(file.url);
    if (!address) return;
    const [, channelId, attachmentId, filename, query] = address;
    if (channelId === message.channel_id && attachmentId === file.id && filename === file.filename
        && audioFilename.test(filename) && (!query || isSignedQuery(query))) return file.url;
}

export function registerVoiceDownload(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.openUrl !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const openUrl = ui.openUrl.bind(ui);
    let active = true;
    let currentUserId: string | undefined;
    const settings = host.settings.define({
        voiceDownloadEnabled: {
            type: "switch", title: "Afficher le téléchargement des messages vocaux", default: preferences.enabled === true
        }
    });

    function source(context: MessageContext) {
        if (active && settings.voiceDownloadEnabled === true && isSnowflake(context.currentUserId)
            && (currentUserId === undefined || context.currentUserId === currentUserId)) return voiceAttachment(context);
    }

    const removeAction = ui.addMessageAction({
        label: "Ouvrir le vocal dans le navigateur",
        visible: context => !!source(context),
        onPress(context) {
            const url = source(context);
            if (!url) return;
            try {
                openUrl(url);
            } catch {
                ui.toast?.("Impossible d’ouvrir le message vocal dans le navigateur.");
            }
        }
    });
    host.onAccountSwitch(userId => { currentUserId = userId; });
    host.onUnload(() => {
        active = false;
        removeAction();
    });
    return {
        title: "Téléchargement des vocaux",
        description: "Ouvre le fichier audio du message vocal sélectionné dans ton navigateur pour l’enregistrer."
    };
}
