/*
 * Midnightcord port of CopyEmojiMarkdown by HappyEnderman and Vishnya.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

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
const customEmoji = /<(a?):([A-Za-z0-9_]{2,32})(?:~[0-9]+)?:([0-9]{17,20})>/;

// Emoji presentation, explicit emoji variation, and modifier sequences. Keep text symbols such as © unchanged.
const emojiBase = String.raw`(?:\p{Emoji_Modifier_Base}\uFE0F?\p{Emoji_Modifier}|\p{Extended_Pictographic}\uFE0F|(?!(?:\p{Emoji_Modifier}|\p{Regional_Indicator}))\p{Emoji_Presentation}\uFE0F?)`;
const unicodeEmoji = new RegExp(
    String.raw`(?:\u{1F3F4}[\u{E0061}-\u{E007A}]{2,6}\u{E007F}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|`
    + emojiBase + "(?:\\u200D" + emojiBase + ")"
    + String.raw`{0,8})(?![\uFE0E\uFE0F\u200D\u{E0020}-\u{E007F}]|\p{Emoji_Modifier})`,
    "gu"
);
const markup = /\\[\s\S]|\|\||(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]+/giu;

function visibleUnicode(content: string): string[] {
    if (content.length > maxUnicodeMessageLength || content.includes("\x60") || /\]\s*\(/u.test(content)) return [];
    const result: string[] = [];
    let cursor = 0;
    let spoiler = false;
    function append(end: number) {
        const part = content.slice(cursor, end);
        for (const match of part.matchAll(unicodeEmoji)) {
            if (part[match.index - 1] === "\u200D") continue;
            if (result.length === maxUnicodeEmoji) return;
            result.push(match[0]);
        }
    }
    for (const match of content.matchAll(markup)) {
        if (!spoiler) append(match.index);
        if (match[0] === "||") spoiler = !spoiler;
        cursor = match.index + match[0].length;
        if (result.length === maxUnicodeEmoji) return result;
    }
    if (!spoiler) append(content.length);
    return result;
}

export function registerCopyEmojiMarkdown(host: Host, defaults: { enabled?: boolean; copyUnicode?: boolean; } = {}) {
    const { ui } = host;
    const scopedUnicode = typeof ui.currentPlace === "function" && typeof host.onUnload === "function"
        && typeof host.onAccountSwitch === "function";
    const settings = host.settings.define({
        copyEmojiMarkdownEnabled: {
            type: "switch",
            title: "Ajouter « Copier les émojis en Markdown » au menu des messages",
            default: defaults.enabled === true
        },
        ...(scopedUnicode && {
            copyEmojiMarkdownUnicode: {
                type: "switch" as const,
                title: "Copier les émojis Unicode depuis les messages",
                default: defaults.copyUnicode !== false
            }
        })
    });

    let active = true;
    let currentUserId: string | undefined;
    host.onAccountSwitch?.(id => { currentUserId = id; });

    function selectedContent(context: MessageContext) {
        if (!active || !settings.copyEmojiMarkdownEnabled || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
        const { message, messageId } = context;
        if (typeof messageId !== "string" || !messageId || message?.id !== messageId
            || typeof message.content !== "string" || message.content.length > maxMessageLength) return;
        return message.content;
    }

    function scopedContent(context: MessageContext) {
        if (settings.copyEmojiMarkdownUnicode !== true) return;
        const text = selectedContent(context);
        const { message } = context;
        if (!text || !message || !isSnowflake(context.messageId) || !isSnowflake(context.currentUserId) || !isSnowflake(context.channelId)
            || message.channel_id !== context.channelId || !hasVisibleMessageFlags(message.flags)
            || (message.type !== undefined && message.type !== 0 && message.type !== 19)
            || message.deleted || message.redacted || message.deleted_at != null) return;
        try {
            const place = ui.currentPlace?.();
            if (place?.currentUserId === context.currentUserId && place.channelId === context.channelId
                && (place.guildId == null || isSnowflake(place.guildId))
                && (context.guildId == null || context.guildId === place.guildId)
                && (message.guild_id == null || message.guild_id === place.guildId)) return text;
        } catch { }
    }

    const removeCustom = ui.addMessageAction({
        label: "Copier les émojis en Markdown",
        visible: context => customEmoji.test(selectedContent(context) ?? ""),
        onPress(context) {
            const content = selectedContent(context);
            if (!content) return;
            const emojis = Array.from(content.matchAll(new RegExp(customEmoji.source, "g")), ([, animated, name, id]) => "<" + animated + ":" + name + ":" + id + ">");
            if (!emojis.length) return;
            ui.copy(emojis.join(" "));
            ui.toast?.(emojis.length === 1 ? "Émoji copié en Markdown." : "Émojis copiés en Markdown.");
        }
    });

    const removeUnicode = scopedUnicode && ui.addMessageAction({
        label: "Copier les émojis Unicode",
        visible: context => visibleUnicode(scopedContent(context) ?? "").length > 0,
        onPress(context) {
            const emojis = visibleUnicode(scopedContent(context) ?? "");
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
        description: scopedUnicode ? "Copie les codes des émojis personnalisés et les émojis Unicode depuis le menu des messages."
            : "Copie les émojis personnalisés d’un message depuis son menu."
    };
}