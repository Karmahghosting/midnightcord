/*
 * Midnightcord port of CopyEmojiMarkdown by HappyEnderman and Vishnya.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";
import { customEmojiMarkdown, visibleCustomEmojis, visibleExpressionSegments } from "./visible-expression-markup.mts";

interface MessageContext {
    messageId: string;
    currentUserId: string | null;
    channelId?: string | null;
    guildId?: string | null;
    message?: {
        id: string;
        content: string;
        channel_id?: string;
        guild_id?: string | null;
        flags?: number;
        type?: number;
        deleted?: unknown;
        redacted?: unknown;
        deleted_at?: unknown;
    };
}

type Switch = { type: "switch"; title: string; default: boolean; };
type Action = { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; };

interface Host {
    settings: {
        define(schema: { copyEmojiMarkdownEnabled: Switch; copyEmojiMarkdownUnicode?: Switch; }):
            { readonly copyEmojiMarkdownEnabled: boolean; readonly copyEmojiMarkdownUnicode?: boolean; };
    };
    ui: {
        currentPlace?(): { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
        addMessageAction(action: Action): (() => void) | void;
        copy(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(listener: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxMessageLength = 32_000;
const maxUnicodeMessageLength = 8_000;
const maxUnicodeEmoji = 64;
const maxCustomEmoji = 64;

// Emoji presentation, explicit emoji variation, and modifier sequences. Keep text symbols such as © unchanged.
const emojiBase = String.raw`(?:\p{Emoji_Modifier_Base}\uFE0F?\p{Emoji_Modifier}|\p{Extended_Pictographic}\uFE0F|(?!(?:\p{Emoji_Modifier}|\p{Regional_Indicator}))\p{Emoji_Presentation}\uFE0F?)`;
const unicodeEmoji = new RegExp(
    String.raw`(?:\u{1F3F4}[\u{E0061}-\u{E007A}]{2,6}\u{E007F}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|`
    + emojiBase + "(?:\\u200D" + emojiBase + ")"
    + String.raw`{0,8})(?![\uFE0E\uFE0F\u200D\u{E0020}-\u{E007F}]|\p{Emoji_Modifier})`,
    "gu"
);
function visibleUnicode(content: string): string[] {
    if (content.length > maxUnicodeMessageLength) return [];
    const result: string[] = [];
    for (const part of visibleExpressionSegments(content)) {
        for (const match of part.matchAll(unicodeEmoji)) {
            if (part[match.index - 1] === "\u200D") continue;
            result.push(match[0]);
            if (result.length === maxUnicodeEmoji) return result;
        }
    }
    return result;
}

export function registerCopyEmojiMarkdown(host: Host, defaults: { enabled?: boolean; copyUnicode?: boolean; } = {}) {
    const { ui } = host;
    const scoped = typeof ui.currentPlace === "function" && typeof host.onUnload === "function"
        && typeof host.onAccountSwitch === "function";
    const settings = host.settings.define({
        copyEmojiMarkdownEnabled: {
            type: "switch",
            title: "Ajouter « Copier les émojis en Markdown » au menu des messages",
            default: defaults.enabled === true
        },
        ...(scoped && {
            copyEmojiMarkdownUnicode: {
                type: "switch" as const,
                title: "Copier les émojis Unicode depuis les messages",
                default: defaults.copyUnicode !== false
            }
        })
    });

    let active = true;
    let currentUserId: string | null | undefined;
    host.onAccountSwitch?.(id => { currentUserId = isSnowflake(id) ? id : null; });

    function selectedContent(context: MessageContext) {
        if (!active || !settings.copyEmojiMarkdownEnabled || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
        const { message, messageId } = context;
        if (!isSnowflake(messageId) || message?.id !== messageId || typeof message.content !== "string"
            || message.content.length > maxMessageLength || !hasVisibleMessageFlags(message.flags)
            || ((message.flags ?? 0) & nonVisibleLogMessageFlags)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || message.deleted || message.redacted || message.deleted_at != null) return;
        if (!scoped) return message.content;
        if (!isSnowflake(context.currentUserId) || !isSnowflake(context.channelId) || message.channel_id !== context.channelId) return;
        try {
            const place = ui.currentPlace?.();
            if (place?.currentUserId === context.currentUserId && place.channelId === context.channelId
                && (place.guildId == null || isSnowflake(place.guildId))
                && (context.guildId == null || context.guildId === place.guildId)
                && (message.guild_id == null || message.guild_id === place.guildId)) return message.content;
        } catch { }
    }

    const removeCustom = ui.addMessageAction({
        label: "Copier les émojis en Markdown",
        visible: context => !visibleCustomEmojis(selectedContent(context) ?? "").next().done,
        onPress(context) {
            const content = selectedContent(context);
            if (!content) return;
            const emojis: string[] = [];
            for (const emoji of visibleCustomEmojis(content)) {
                emojis.push(customEmojiMarkdown(emoji));
                if (emojis.length === maxCustomEmoji) break;
            }
            if (!emojis.length) return;
            ui.copy(emojis.join(" "));
            ui.toast?.(emojis.length === 1 ? "Émoji copié en Markdown." : "Émojis copiés en Markdown.");
        }
    });

    const unicodeContent = (context: MessageContext) => settings.copyEmojiMarkdownUnicode === true ? selectedContent(context) ?? "" : "";
    const removeUnicode = scoped && ui.addMessageAction({
        label: "Copier les émojis Unicode",
        visible: context => visibleUnicode(unicodeContent(context)).length > 0,
        onPress(context) {
            const emojis = visibleUnicode(unicodeContent(context));
            if (!emojis.length) return;
            ui.copy(emojis.join(" "));
            ui.toast?.(emojis.length === 1 ? "Émoji Unicode copié." : "Émojis Unicode copiés.");
        }
    });

    host.onUnload?.(() => {
        active = false;
        removeCustom?.();
        if (typeof removeUnicode === "function") removeUnicode();
    });

    return {
        title: "Markdown des émojis",
        description: scoped ? "Copie les codes des émojis personnalisés et les émojis Unicode depuis le menu des messages."
            : "Copie les émojis personnalisés d’un message depuis son menu."
    };
}
