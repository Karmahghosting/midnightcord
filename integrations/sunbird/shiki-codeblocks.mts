/*
 * Midnightcord port of the code preview and copy actions in ShikiCodeblocks.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { unindentCodeBody } from "./outgoing-text.mts";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

interface Place {
    currentUserId?: string | null;
    channelId?: string | null;
    guildId?: string | null;
}

interface MessageContext extends Place {
    messageId: string;
    message?: {
        id: string;
        content: string;
        channel_id?: string;
        guild_id?: string | null;
        flags?: number;
        deleted?: boolean;
        deleted_at?: string | null;
        redacted?: boolean;
    };
}
interface Host {
    settings: {
        define(schema: {
            shikiCodeblocksEnabled: { type: "switch"; title: string; default: boolean; onChange(value: boolean): void; };
        }): { readonly shikiCodeblocksEnabled: boolean; };
    };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(action: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        showSheet?(options: { title: string; text: string; monospace: boolean; highlight: boolean; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

interface CodeBlock { text: string; language?: string; }

const maxMessage = 32_000;
const maxBlock = 8_000;
const maxBlocks = 12;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function extractCodeBlocks(content: string, limit = maxBlocks) {
    const blocks: CodeBlock[] = [];
    let opening: { offset: number; width: number; language?: string; } | undefined;
    for (const match of content.matchAll(/^ {0,3}(`{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
        const [line, backticks, suffix] = match;
        if (!opening) {
            if (!line.endsWith("\n") || suffix.includes("`")) continue;
            const language = suffix.trim();
            opening = {
                offset: match.index + line.length,
                width: backticks.length,
                language: /^[a-z0-9][a-z0-9_.+#-]{0,23}$/i.test(language) ? language : undefined
            };
        } else if (backticks.length >= opening.width && /^[ \t]*$/.test(suffix)) {
            const length = match.index - opening.offset;
            if (length <= maxBlock) {
                const text = content.slice(opening.offset, match.index);
                if (text.trim()) blocks.push({ text, language: opening.language });
            }
            if (blocks.length >= limit) break;
            opening = undefined;
        }
    }
    return blocks;
}

export function registerShikiCodeblocks(host: Host, preferences: { enabled?: boolean; } = {}, readUnindent = () => false) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.choose !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.copy !== "function") return;
    const choose = ui.choose.bind(ui);
    const showSheet = ui.showSheet.bind(ui);
    const copy = ui.copy.bind(ui);
    let active = true;
    let generation = 0;
    let currentUserId: string | undefined;
    const settings = host.settings.define({
        shikiCodeblocksEnabled: {
            type: "switch", title: "Prévisualiser et copier les blocs de code",
            default: preferences.enabled === true,
            onChange(enabled) { if (!enabled) generation++; }
        }
    });

    function selectedContent(context: MessageContext, openedIn = generation) {
        if (!active || openedIn !== generation || settings.shikiCodeblocksEnabled !== true
            || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
        const { message, messageId } = context;
        if (!isSnowflake(messageId) || message?.id !== messageId || typeof message.content !== "string"
            || message.content.length > maxMessage || !hasVisibleMessageFlags(message.flags)
            || message.deleted || message.redacted || message.deleted_at != null) return;
        if (ui.currentPlace) {
            if (!isSnowflake(context.currentUserId) || !isSnowflake(context.channelId) || message.channel_id !== context.channelId) return;
            try {
                const place = ui.currentPlace();
                if (context.currentUserId !== place.currentUserId || context.channelId !== place.channelId
                    || (context.guildId != null && context.guildId !== place.guildId)
                    || (message.guild_id != null && message.guild_id !== place.guildId)) return;
            } catch { return; }
        }
        return message.content;
    }

    async function openCodeBlocks(context: MessageContext, content: string, openedIn: number) {
        const blocks = extractCodeBlocks(content);
        if (!blocks.length) return;
        const index = blocks.length === 1 ? 0 : await choose({
            title: "Choisir un bloc de code",
            options: blocks.map((block, index) => `Bloc ${index + 1}${block.language ? " · " + block.language : ""}`)
        });
        const block = Number.isInteger(index) && index >= 0 ? blocks[index] : undefined;
        if (!block || selectedContent(context, openedIn) !== content) return;
        const display = ui.currentPlace && readUnindent() === true ? unindentCodeBody(block.text) : block.text;
        const normalized = display !== block.text;
        const choice = await showSheet({
            title: block.language ? `Bloc de code · ${block.language}` : "Bloc de code",
            text: display, monospace: true, highlight: true,
            options: normalized ? ["Copier le code désindenté", "Copier le code original"] : ["Copier le code"]
        });
        if (selectedContent(context, openedIn) !== content) return;
        if (choice === 0 && (!normalized || readUnindent() === true)) copy(display);
        else if (choice === 1 && normalized) copy(block.text);
        else return;
        ui.toast?.("Code copié.");
    }

    const removeAction = ui.addMessageAction({
        label: "Voir les blocs de code",
        visible: context => Boolean(extractCodeBlocks(selectedContent(context) ?? "", 1).length),
        onPress(context) {
            const openedIn = generation;
            const content = selectedContent(context, openedIn);
            if (content === undefined) return;
            void openCodeBlocks(context, content, openedIn).catch(() => {
                if (selectedContent(context, openedIn) !== undefined) ui.toast?.("Impossible d’afficher le bloc de code.");
            });
        }
    });

    host.onAccountSwitch?.(id => { currentUserId = id; generation++; });
    host.onUnload?.(() => {
        if (!active) return;
        active = false;
        generation++;
        removeAction();
    });
    return { title: "Blocs de code", description: "Ouvre les blocs de code complets dans le lecteur coloré de Sunbird et copie leur source sur demande." };
}
