/*
 * Midnightcord port of UncompressedImages.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface Attachment {
    id: string;
    filename: string;
    url: string;
    proxy_url?: string;
    width?: number | null;
    height?: number | null;
    content_type?: string;
    ephemeral?: boolean;
    is_spoiler?: boolean;
    is_thumbnail?: boolean;
    flags?: number;
}

interface MessageContext {
    messageId: string;
    currentUserId: string | null;
    message?: { id: string; channel_id: string; flags?: number; attachments?: Attachment[]; };
}

interface Host {
    settings: {
        define(schema: { uncompressedImagesEnabled: {
            type: "switch";
            title: string;
            default: boolean;
            onChange(): void;
        }; }): { readonly uncompressedImagesEnabled: boolean; };
    };
    ui: {
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        choose?(options: { title: string; options: string[]; }): Promise<number>;
        openUrl?(url: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (userId: string) => void): void;
    onUnload?(cleanup: () => void): void;
}

const cdnPrefix = "https://cdn.discordapp.com/attachments/";
const discordAttachment = /^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\/(\d+)\/(\d+)\/([^/?#]+)(?:\?([^#]+))?(?![\s\S])/;
const imageExtension = /\.(?:png|jpe?g|webp|avif|gif|bmp)(?![\s\S])/i;
const imageType = /^image\/(?:png|jpe?g|webp|avif|gif|bmp|x-ms-bmp)(?:\s*;|$)/i;
const transforms = new Set(["width", "height", "format", "quality"]);
const hiddenAttachmentFlags = (1 << 1) | (1 << 3) | (1 << 4) | (1 << 6) | (1 << 7);
const unsupportedMessageFlags = (1 << 6) | (1 << 15); // Ephemeral or component-defined visibility.
const maxAttachments = 25;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && value.length >= 17 && value.length <= 20 && value[0] !== "0"
        && !/\D/.test(value) && (value.length < 20 || value <= "18446744073709551615");
}

function hasVisibleFlags(flags: number | undefined, hiddenFlags: number) {
    return flags === undefined || (Number.isInteger(flags) && flags >= 0 && flags <= 0xffffffff && !(flags & hiddenFlags));
}

export function hasVisibleMessageFlags(flags: number | undefined) {
    return hasVisibleFlags(flags, unsupportedMessageFlags);
}

export function isVisibleAttachment(attachment: Pick<Attachment, "id" | "filename" | "ephemeral" | "is_spoiler" | "is_thumbnail" | "flags">) {
    return attachment && isSnowflake(attachment.id) && typeof attachment.filename === "string"
        && !/^SPOILER_/i.test(attachment.filename) && !/[/\\%\u0000-\u001f\u007f]/.test(attachment.filename)
        && !attachment.ephemeral && !attachment.is_spoiler && !attachment.is_thumbnail
        && hasVisibleFlags(attachment.flags, hiddenAttachmentFlags);
}

function hasDimension(value: number | null | undefined) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function originalQuery(query: string | undefined) {
    if (!query) return "";
    const fields = query.split("&");
    if (fields.at(-1) === "") fields.pop();
    const seen = new Set<string>();
    const signature: string[] = [];
    for (const field of fields) {
        const pair = /^([a-z]+)=([0-9a-z._-]{1,64})(?![\s\S])/i.exec(field);
        if (!pair || seen.has(pair[1])) return;
        const [, name, value] = pair;
        seen.add(name);
        if (transforms.has(name)) continue;
        const valid = name === "hm" ? /^[\da-f]{64}$/i.test(value) : (name === "ex" || name === "is") && /^[\da-f]{1,16}$/i.test(value);
        if (!valid) return;
        signature.push(field);
    }
    if (!signature.length) return "";
    if (signature.length === 3) return "?" + signature.join("&");
}

export function originalUrl(value: unknown, channelId: string, attachment: Attachment) {
    // The target stays on Discord's CDN and the requested attachment path is bound to the cached record.
    if (typeof value !== "string" || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(value)) return;
    const match = discordAttachment.exec(value);
    if (!match) return;
    const [, channel, id, filename, query] = match;
    if (channel !== channelId || id !== attachment.id) return;
    try { if (decodeURIComponent(filename) !== attachment.filename) return; }
    catch { return; }
    const original = originalQuery(query);
    if (original !== undefined) return `${cdnPrefix}${channel}/${id}/${filename}${original}`;
}

function imagesFrom({ messageId, message }: MessageContext) {
    if (!isSnowflake(messageId) || message?.id !== messageId || !isSnowflake(message.channel_id)
        || !hasVisibleMessageFlags(message.flags) || !Array.isArray(message.attachments)) return [];

    const images = [];
    for (const attachment of message.attachments.slice(0, maxAttachments)) {
        if (!isVisibleAttachment(attachment) || !hasDimension(attachment.width) || !hasDimension(attachment.height) || !imageExtension.test(attachment.filename)
            || (attachment.content_type !== undefined && !imageType.test(attachment.content_type))) continue;
        const address = originalUrl(attachment.url, message.channel_id, attachment)
            ?? originalUrl(attachment.proxy_url, message.channel_id, attachment);
        if (address) images.push({ id: attachment.id, label: attachment.filename, address });
    }
    return images;
}

export function registerUncompressedImages(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.addMessageAction !== "function" || typeof ui.openUrl !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const choose = typeof ui.choose === "function" ? ui.choose.bind(ui) : undefined;
    const openUrl = ui.openUrl.bind(ui);
    let active = true;
    let currentUserId: string | undefined;
    let pending: object | undefined;
    const settings = host.settings.define({
        uncompressedImagesEnabled: {
            type: "switch", title: "Ouvrir les images originales depuis le menu des messages", default: defaults.enabled === true,
            onChange() { pending = undefined; }
        }
    });

    function images(context: MessageContext) {
        if (active && settings.uncompressedImagesEnabled === true && isSnowflake(context.currentUserId)
            && (currentUserId === undefined || context.currentUserId === currentUserId)) return imagesFrom(context);
        return [];
    }

    async function open(context: MessageContext) {
        const candidates = images(context);
        if (!candidates.length || pending) return;
        const ticket = {};
        pending = ticket;
        try {
            if (candidates.length === 1) {
                openUrl(candidates[0].address);
                return;
            }
            if (!choose) return;
            const index = await choose({ title: "Ouvrir l’image originale", options: candidates.map(image => image.label) });
            const selected = Number.isInteger(index) ? candidates[index] : undefined;
            if (pending === ticket && selected && images(context).some(image => image.id === selected.id && image.address === selected.address)) {
                openUrl(selected.address);
            }
        } catch {
            if (pending === ticket) ui.toast?.("Impossible d’ouvrir l’image originale.");
        } finally {
            if (pending === ticket) pending = undefined;
        }
    }

    const removeAction = ui.addMessageAction({
        label: "Ouvrir l’image originale",
        visible(context) {
            const count = images(context).length;
            return count === 1 || (count > 1 && choose !== undefined);
        },
        onPress(context) { void open(context); }
    });
    host.onAccountSwitch(userId => {
        currentUserId = userId;
        pending = undefined;
    });
    host.onUnload(() => {
        if (!active) return;
        active = false;
        pending = undefined;
        removeAction();
    });

    return {
        title: "Images originales",
        description: "Ouvre une image jointe dans sa taille d’origine depuis le menu du message."
    };
}
