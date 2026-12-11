/*
 * Midnightcord port of BetterGifAltText's descriptive GIF labels.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface Media {
    url?: string;
    content_type?: string;
    description?: string;
}
interface Attachment extends Media {
    filename?: string;
    is_spoiler?: boolean;
}
interface Embed {
    type?: string;
    url?: string;
    image?: Media;
    thumbnail?: Media;
    video?: Media;
}
interface MessageContext {
    messageId: string;
    message?: { id: string; content?: string; flags?: number; attachments?: Attachment[]; embeds?: Embed[]; };
}
interface Remover { (): void; update?(messageId?: string): void; }
interface Host {
    settings: {
        define(schema: {
            betterGifAltTextEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        }): { readonly betterGifAltTextEnabled: boolean; };
    };
    ui: {
        addMessageAccessory?(options: {
            placement: "content";
            render(context: MessageContext): { text: string; } | null;
        }): Remover;
    };
    onUnload?(cleanup: () => void): void;
}

const gifMime = /^image\/gif(?:\s*;|$)/i;
const gifExtension = /\.gif$/i;
const mediaExtension = /\.(?:gifv?|webp|mp4|png|jpe?g|avif)$/i;
const maxLabels = 5;
const maxCandidates = 10;
const suppressEmbeds = 1 << 2;

function isSnowflake(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{16,19}$/.test(value)
        && (value.length < 20 || value <= "18446744073709551615");
}

function hasDescription(media?: Media) {
    const text = media?.description;
    return typeof text === "string" && Boolean(text.trim()) && !/^gif$/i.test(text.trim());
}

function urlFilename(url: unknown) {
    if (typeof url !== "string" || url.length > 2048 || /[\s\\<>|]/.test(url)) return;
    const path = /^https:\/\/[a-z\d][a-z\d.-]*\/([^?#]+)(?:[?#].*)?$/i.exec(url)?.[1];
    return decodeFilename(path?.slice(path.lastIndexOf("/") + 1));
}

function decodeFilename(filename: unknown) {
    if (typeof filename !== "string" || filename.length > 200) return;
    let name: string;
    try { name = decodeURIComponent(filename); } catch { return; }
    if (!/[\\/?#&<>|\p{C}]/u.test(name)) return name;
}

function gifLabel(filename?: string) {
    if (!filename || /^spoiler_/i.test(filename)) return;
    const stem = filename.replace(mediaExtension, "");
    if (/^[\da-f]{16,}$/i.test(stem) || (/^[a-z\d]{20,}$/i.test(stem) && /\d/.test(stem))) return;
    const words = stem.replace(/\d/g, "").match(/[\p{L}\p{M}\p{S}]+(?:['’][\p{L}\p{M}]+)*/gu);
    if (!words?.length) return;
    while (words.length > 1 && /^gif$/i.test(words[words.length - 1])) words.pop();
    const label = words.slice(0, 20).join(" ");
    if (/^(?:gif|giphy|tenor|image|media|video|animation)$/i.test(label)) return;
    if (label.length <= 120) return label;
    const characters = Array.from(label);
    return characters.length <= 120 ? label : characters.slice(0, 119).join("") + "…";
}

function attachmentLabel(attachment: Attachment) {
    if (!attachment || attachment.is_spoiler || /^spoiler_/i.test(attachment.filename ?? "") || hasDescription(attachment)) return;
    const filename = decodeFilename(attachment.filename) ?? urlFilename(attachment.url);
    const isGif = typeof attachment.content_type === "string" && attachment.content_type
        ? gifMime.test(attachment.content_type) : typeof filename === "string" && gifExtension.test(filename);
    if (isGif) return gifLabel(filename);
}

function embedLabel(embed: Embed) {
    if (!embed) return;
    const media = [embed.image, embed.video, embed.thumbnail];
    if (media.some(hasDescription)) return;
    const filenames = media.map(item => urlFilename(item?.url));
    const isGif = embed.type === "gifv" || media.some((item, index) => {
        const type = item?.content_type;
        const filename = filenames[index];
        return type ? gifMime.test(type) : typeof filename === "string" && gifExtension.test(filename);
    });
    if (!isGif || filenames.some(name => name && /^spoiler_/i.test(name))) return;
    return [...filenames, urlFilename(embed.url)].map(gifLabel).find(Boolean);
}

export function registerBetterGifAltText(host: Host, preferences: { enabled?: boolean; } = {}) {
    if (typeof host.ui.addMessageAccessory !== "function") return;
    let active = true;
    let accessory: Remover | undefined;
    function refresh() { if (active) accessory?.update?.(); }
    const settings = host.settings.define({
        betterGifAltTextEnabled: {
            type: "switch",
            title: "Afficher un libellé descriptif pour les GIF",
            default: preferences.enabled === true,
            onChange: refresh
        }
    });

    accessory = host.ui.addMessageAccessory({
        placement: "content",
        render({ message, messageId }) {
            if (!active || settings.betterGifAltTextEnabled !== true || !isSnowflake(messageId) || message?.id !== messageId
                || (typeof message.content === "string" && message.content.includes("||"))) return null;
            const labels = new Map<string, string>();
            function add(label?: string) {
                if (!label || labels.size >= maxLabels) return;
                const key = label.toLowerCase();
                if (!labels.has(key)) labels.set(key, label);
            }
            if (Array.isArray(message.attachments)) message.attachments.slice(0, maxCandidates).forEach(item => add(attachmentLabel(item)));
            if (!(typeof message.flags === "number" && (message.flags & suppressEmbeds)) && Array.isArray(message.embeds)) {
                message.embeds.slice(0, maxCandidates).forEach(item => add(embedLabel(item)));
            }
            return labels.size ? { text: "GIF · " + [...labels.values()].join(" · ") } : null;
        }
    });
    host.onUnload?.(() => {
        active = false;
        const remove = accessory;
        accessory = undefined;
        remove?.();
    });

    return {
        title: "Libellés des GIF",
        description: "Ajoute un libellé lisible sous les GIF quand le cache du message fournit un nom de fichier descriptif.",
        refresh
    };
}
