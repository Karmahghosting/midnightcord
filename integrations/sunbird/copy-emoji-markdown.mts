/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface MessageContext {
    messageId: string;
    currentUserId: string | null;
    message?: { id: string; content: string; };
}

interface Host {
    settings: {
        define(schema: { copyEmojiMarkdownEnabled: { type: "switch"; title: string; default: boolean; }; }): { copyEmojiMarkdownEnabled: boolean; };
    };
    ui: {
        addMessageAction(action: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): void;
        copy(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(listener: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const maxMessageLength = 32_000;
const customEmoji = /<(a?):([A-Za-z0-9_]{2,32})(?:~[0-9]+)?:([0-9]{17,20})>/;

export function registerCopyEmojiMarkdown(host: Host, defaults: { enabled?: boolean; } = {}) {
    const settings = host.settings.define({
        copyEmojiMarkdownEnabled: {
            type: "switch",
            title: "Ajouter « Copier les émojis en Markdown » au menu des messages",
            default: defaults.enabled === true
        }
    });

    let active = true;
    let currentUserId: string | undefined;
    host.onAccountSwitch?.(id => { currentUserId = id; });
    host.onUnload?.(() => { active = false; });

    function selectedContent(context: MessageContext) {
        if (!active || !settings.copyEmojiMarkdownEnabled || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
        const { message, messageId } = context;
        if (typeof messageId !== "string" || !messageId || message?.id !== messageId
            || typeof message.content !== "string" || message.content.length > maxMessageLength) return;
        return message.content;
    }

    host.ui.addMessageAction({
        label: "Copier les émojis en Markdown",
        visible: context => customEmoji.test(selectedContent(context) ?? ""),
        onPress(context) {
            const content = selectedContent(context);
            if (!content) return;
            const emojis = Array.from(content.matchAll(new RegExp(customEmoji.source, "g")), ([, animated, name, id]) => `<${animated}:${name}:${id}>`);
            if (!emojis.length) return;
            host.ui.copy(emojis.join(" "));
            host.ui.toast?.(emojis.length === 1 ? "Émoji copié en Markdown." : "Émojis copiés en Markdown.");
        }
    });

    return {
        title: "Markdown des émojis",
        description: "Copie les émojis personnalisés d’un message depuis son menu."
    };
}
