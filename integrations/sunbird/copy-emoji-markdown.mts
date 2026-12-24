/*
 * Midnightcord port of CopyEmojiMarkdown by HappyEnderman and Vishnya.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { type GuildAction, type GuildMenu, type ServerEmojiReader, selectedGuild, serverEmojis } from "./server-emojis.mts";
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

type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type Action = { label: string; visible(context: MessageContext): boolean; onPress(context: MessageContext): void; };

interface Host {
    discord?: { getForForeground?: ServerEmojiReader; canReadForForeground?(path: string): boolean; };
    settings: {
        define(schema: { copyEmojiMarkdownEnabled: Switch; copyEmojiMarkdownUnicode?: Switch; }):
            { readonly copyEmojiMarkdownEnabled: boolean; readonly copyEmojiMarkdownUnicode?: boolean; };
    };
    ui: {
        currentPlace?(): { channelId?: string | null; guildId?: string | null; currentUserId?: string | null; };
        addMessageAction(action: Action): (() => void) | void;
        addMenuAction?(action: GuildAction): () => void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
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
    type Source = { account: string; channel: string; guild: string; };
    let offered: Source | undefined;
    let pending: Source | undefined;
    function reset() { offered = pending = undefined; }
    const scoped = typeof ui.currentPlace === "function" && typeof host.onUnload === "function"
        && typeof host.onAccountSwitch === "function";
    const settings = host.settings.define({
        copyEmojiMarkdownEnabled: {
            type: "switch",
            title: "Ajouter « Copier les émojis en Markdown » au menu des messages",
            default: defaults.enabled === true, onChange: reset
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
    host.onAccountSwitch?.(id => { currentUserId = isSnowflake(id) ? id : null; reset(); });

    const read = host.discord?.getForForeground?.bind(host.discord);
    const choose = ui.choose?.bind(ui);
    function source(context: GuildMenu): Source | undefined {
        if (!active || settings.copyEmojiMarkdownEnabled !== true) return;
        try {
            const place = ui.currentPlace?.();
            if (!place || !isSnowflake(place.currentUserId) || !isSnowflake(place.channelId) || !isSnowflake(place.guildId)
                || (currentUserId !== undefined && currentUserId !== place.currentUserId)
                || selectedGuild(context, place.currentUserId) !== place.guildId
                || host.discord?.canReadForForeground?.(`/guilds/${place.guildId}/emojis`) !== true) return;
            return { account: place.currentUserId, channel: place.channelId, guild: place.guildId };
        } catch { }
    }
    async function pick(context: GuildMenu, selection: Source) {
        if (!read || !choose || pending) return;
        const { account, channel, guild } = selection;
        pending = selection;
        function current() {
            const place = source(context);
            return pending === selection && place?.account === account && place.channel === channel && place.guild === guild;
        }
        try {
            const items = await serverEmojis(read, account, guild, current);
            if (!current()) return;
            if (!items?.length) return ui.toast?.(items ? "Aucun émoji disponible." : "Liste des émojis indisponible.");
            const size = 16;
            let start = 0;
            while (current()) {
                const page = items.slice(start, start + size);
                const options = page.map(item => `:${item.name}: ${item.animated ? "· animé " : ""}· ${item.id}`);
                const previous = start ? options.push("Page précédente") - 1 : undefined;
                const next = start + size < items.length ? options.push("Page suivante") - 1 : undefined;
                const index = await choose({ title: `Émojis · ${1 + start / size}/${Math.ceil(items.length / size)}`, options });
                if (!current() || !Number.isSafeInteger(index) || index < 0 || index >= options.length) return;
                if (index === previous) { start -= size; continue; }
                if (index === next) { start += size; continue; }
                ui.copy(customEmojiMarkdown(page[index]));
                ui.toast?.("Émoji copié en Markdown.");
                return;
            }
        } catch {
            if (current()) ui.toast?.("Impossible de copier cet émoji.");
        } finally { if (pending === selection) pending = undefined; }
    }
    const removePicker = scoped && choose && read && host.discord?.canReadForForeground ? ui.addMenuAction?.({
        target: "guild",
        label: "Copier un émoji du serveur en Markdown",
        visible(context) {
            offered = source(context);
            return !!offered;
        },
        onPress(context) {
            const before = offered;
            offered = undefined;
            const after = source(context);
            if (before && before.account === after?.account && before.guild === after.guild && before.channel === after.channel)
                void pick(context, before);
        }
    }) : undefined;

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
        reset();
        removePicker?.();
        removeCustom?.();
        if (typeof removeUnicode === "function") removeUnicode();
    });

    return {
        title: "Markdown des émojis",
        description: scoped ? "Copie les codes des émojis personnalisés et les émojis Unicode depuis le menu des messages."
            : "Copie les émojis personnalisés d’un message depuis son menu."
    };
}
