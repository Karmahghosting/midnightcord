/*
 * Midnightcord port of cached reply and forwarded-message previews.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface PreviewMessage {
    content?: string;
    flags?: number;
    attachments?: unknown[];
    embeds?: unknown[];
}
interface MessageContext {
    messageId: string;
    currentUserId?: string | null;
    message?: {
        id: string;
        channel_id: string;
        type?: number;
        message_reference?: { type?: number; message_id?: string; channel_id?: string; };
        referenced_message?: (PreviewMessage & { id: string; channel_id: string; author?: { global_name?: string | null; username?: string; }; }) | null;
        message_snapshots?: { message?: PreviewMessage; }[];
    };
}
interface Setting { type: "switch"; title: string; default: boolean; onChange(): void; }
interface PageSection { type: "text"; title?: string; text: string; }
interface PageHandle { close(): void; }
interface Host {
    settings: {
        define(schema: {
            messageLinkTooltipEnabled: Setting;
            messageLinkTooltipOnReply: Setting;
            messageLinkTooltipOnForward: Setting;
        }): {
            readonly messageLinkTooltipEnabled: boolean;
            readonly messageLinkTooltipOnReply: boolean;
            readonly messageLinkTooltipOnForward: boolean;
        };
    };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        openPage?(options: { title: string; sections: PageSection[]; }): PageHandle;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

type PreviewSource = { type: "reply" | "forward"; author?: string; message: PreviewMessage; };

const replyType = 19;
const forwardReference = 1;
const suppressEmbeds = 1 << 2;
const ephemeral = 1 << 6;
const maxContentLength = 32_000;
const previewLength = 2_000;
const maximumMediaCount = 10;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function authorName(value: unknown) {
    if (typeof value !== "string" || value.length > 80 || /[\p{C}]/u.test(value)) return;
    return value.trim() || undefined;
}

function messageSource({ messageId, message }: MessageContext): PreviewSource | undefined {
    if (!isSnowflake(messageId) || message?.id !== messageId || !isSnowflake(message.channel_id)) return;
    const ref = message.message_reference;
    if (!isSnowflake(ref?.message_id) || ref.message_id === messageId || !isSnowflake(ref.channel_id)) return;
    if (ref.type === forwardReference) {
        const snapshots = message.message_snapshots;
        if (Array.isArray(snapshots) && snapshots.length === 1 && snapshots[0]?.message) {
            return { type: "forward", message: snapshots[0].message };
        }
        return;
    }

    const source = message.referenced_message;
    if (message.type !== replyType || (ref.type !== undefined && ref.type !== 0) || !source
        || source.id !== ref.message_id || source.channel_id !== ref.channel_id || ref.channel_id !== message.channel_id) return;
    return { type: "reply", author: authorName(source.author?.global_name) ?? authorName(source.author?.username), message: source };
}

function previewSections({ author, message }: PreviewSource) {
    const flags = typeof message.flags === "number" ? message.flags : 0;
    if (flags & ephemeral) return;
    let text = typeof message.content === "string" && message.content.length <= maxContentLength
        ? message.content.replace(/\|\|[\s\S]*?(?:\|\||$)/g, "[spoiler masqué]").replaceAll("\0", "").trim()
        : "";
    if (text.length > previewLength) text = text.slice(0, previewLength - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
    const attachments = Array.isArray(message.attachments) ? Math.min(message.attachments.length, maximumMediaCount) : 0;
    const embeds = !(flags & suppressEmbeds) && Array.isArray(message.embeds) ? Math.min(message.embeds.length, maximumMediaCount) : 0;
    const media = [
        attachments === 1 ? "1 pièce jointe" : attachments > 1 ? `${attachments} pièces jointes` : "",
        embeds === 1 ? "1 aperçu intégré" : embeds > 1 ? `${embeds} aperçus intégrés` : ""
    ].filter(Boolean).join(" · ");

    const sections: PageSection[] = [];
    if (text) sections.push({ type: "text", title: author, text });
    if (media) sections.push({ type: "text", title: text ? undefined : author, text: media });
    return sections.length ? sections : undefined;
}

export function registerMessageLinkTooltip(host: Host, preferences: { enabled?: boolean; onReply?: boolean; onForward?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.openPage !== "function") return;
    const openPage = ui.openPage.bind(ui);
    let active = true;
    let currentUserId: string | undefined;
    let page: PageHandle | undefined;

    function closePreview() {
        const previous = page;
        page = undefined;
        try { previous?.close(); } catch { }
    }

    const settings = host.settings.define({
        messageLinkTooltipEnabled: {
            type: "switch", title: "Activer les aperçus des messages d’origine", default: preferences.enabled === true, onChange: closePreview
        },
        messageLinkTooltipOnReply: {
            type: "switch", title: "Aperçu depuis les réponses", default: preferences.onReply !== false, onChange: closePreview
        },
        messageLinkTooltipOnForward: {
            type: "switch", title: "Aperçu depuis les messages transférés", default: preferences.onForward !== false, onChange: closePreview
        }
    });

    function selected(context: MessageContext) {
        if (!active || settings.messageLinkTooltipEnabled !== true || (currentUserId !== undefined && context.currentUserId !== currentUserId)) return;
        const source = messageSource(context);
        if (source && (source.type === "reply" ? settings.messageLinkTooltipOnReply : settings.messageLinkTooltipOnForward)) return source;
    }

    const removeAction = ui.addMessageAction({
        label: "Prévisualiser le message d’origine",
        visible: context => {
            const source = selected(context);
            return Boolean(source && previewSections(source));
        },
        onPress(context) {
            const source = selected(context);
            if (!source) return;
            const sections = previewSections(source);
            if (!sections) return;
            closePreview();
            try {
                page = openPage({
                    title: source.type === "reply" ? "Message cité" : "Message transféré",
                    sections
                });
            } catch {
                ui.toast?.("Impossible d’afficher l’aperçu du message.");
            }
        }
    });
    host.onAccountSwitch?.(id => { currentUserId = id; closePreview(); });
    host.onUnload?.(() => {
        if (!active) return;
        active = false;
        closePreview();
        if (typeof removeAction === "function") removeAction();
    });

    return { title: "Aperçu des messages liés", description: "Prévisualise dans son menu un message cité ou transféré déjà présent dans le cache de Sunbird." };
}
