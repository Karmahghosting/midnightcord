/*
 * Midnightcord port of the RevealAllSpoilers text action.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { transformOutsideCode } from "./outgoing-text.mjs";

interface MessageContext {
    messageId: string;
    currentUserId: string | null;
    message?: { id: string; content: string; };
}

interface Page {
    close(): void;
}

interface Host {
    settings: {
        define(schema: {
            revealAllSpoilersEnabled: { type: "switch"; title: string; default: boolean; onChange(value: boolean): void; };
        }): { readonly revealAllSpoilersEnabled: boolean; };
    };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        openPage?(options: { title: string; sections: { type: "text"; text: string; }[]; }): Page;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (userId: string) => void): void;
}

const maxMessageLength = 4_000;
const hiddenDelimiter = "\u0000\u0000";

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}(?![\s\S])/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function textSpoilers(content: string, limit = Infinity) {
    if (content.length > maxMessageLength || !content.includes("||") || content.includes("\u0000")) return [];
    // Keep offsets while marking only unescaped delimiters outside inline and fenced code.
    const marked = transformOutsideCode(content, plain => plain.replace(/\\[\s\S]|\|\|/g, delimiter =>
        delimiter === "||" ? hiddenDelimiter : delimiter));
    const spoilers: string[] = [];
    let start: number | undefined;
    for (const { index } of marked.matchAll(/\u0000\u0000/g)) {
        if (start === undefined) {
            start = index + 2;
        } else {
            const text = content.slice(start, index);
            if (text.trim()) spoilers.push(text);
            if (spoilers.length === limit) break;
            start = undefined;
        }
    }
    return spoilers;
}

export function registerRevealAllSpoilers(host: Host, preferences: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.openPage !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const openPage = ui.openPage.bind(ui);
    let page: Page | undefined;
    let active = true;
    let currentUserId: string | undefined;

    function dismiss() {
        const previous = page;
        page = undefined;
        previous?.close();
    }

    const settings = host.settings.define({
        revealAllSpoilersEnabled: {
            type: "switch",
            title: "Afficher les spoilers texte depuis le menu d’un message",
            default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) dismiss(); }
        }
    });

    function selected(context: MessageContext) {
        if (active && settings.revealAllSpoilersEnabled === true && isSnowflake(context.currentUserId)
            && (currentUserId === undefined || context.currentUserId === currentUserId)
            && isSnowflake(context.messageId) && context.message?.id === context.messageId
            && typeof context.message.content === "string") return context.message.content;
        return "";
    }

    const removeAction = ui.addMessageAction({
        label: "Afficher les spoilers texte",
        visible: context => textSpoilers(selected(context), 1).length === 1,
        onPress(context) {
            const spoilers = textSpoilers(selected(context));
            if (!spoilers.length) return;
            try {
                dismiss();
                page = openPage({
                    title: "Spoilers du message",
                    sections: [{ type: "text", text: spoilers.join("\n\n") }]
                });
            } catch {
                ui.toast?.("Impossible d’afficher les spoilers du message.");
            }
        }
    });
    host.onAccountSwitch(userId => {
        currentUserId = userId;
        dismiss();
    });
    host.onUnload(() => {
        active = false;
        removeAction?.();
        dismiss();
    });
    return {
        title: "Afficher les spoilers",
        description: "Ouvre tous les spoilers texte d’un message dans une vue locale."
    };
}
