/*
 * Midnightcord port of UncompressedImages.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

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

interface Place {
    currentUserId?: string | null;
    channelId?: string | null;
    guildId?: string | null;
}

interface MessageContext extends Place {
    messageId: string;
    message?: unknown;
}

type Scope = { account: string; channel: string; guild: string | null; message: string; };
type Image = { id: string; label: string; address: string; width: number; height: number; };
type Selection = { scope: Scope; images: Image[]; };
type Change = { id?: unknown; ids?: unknown; channel_id?: unknown; guild_id?: unknown; };
type Reply = { ok: boolean; status: number; text(): string; };

interface Host {
    settings: {
        define(schema: { uncompressedImagesEnabled: {
            type: "switch";
            title: string;
            default: boolean;
            onChange(): void;
        }; }): { readonly uncompressedImagesEnabled: boolean; };
    };
    discord?: { getForForeground?(account: string, path: string): Promise<Reply>; };
    gateway?: { messageUpdate?: unknown; messageDelete?: unknown; messageDeleteBulk?: unknown; };
    on?(signal: unknown, handler: (change: Change) => void): void;
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): (() => void) | void;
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
const maxMessageJson = 524_288;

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

function hasDimension(value: unknown): value is number {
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

function imagesFrom(scope: Scope, input: unknown): Image[] {
    if (input == null || typeof input !== "object" || Array.isArray(input)) return [];
    const message = input as Record<string, unknown>;
    if (message.id !== scope.message || message.channel_id !== scope.channel
        || (message.guild_id != null && message.guild_id !== scope.guild)
        || (message.type !== undefined && message.type !== 0 && message.type !== 19)
        || message.deleted === true || message.deleted_at != null || message.redacted === true
        || (message.flags !== undefined && typeof message.flags !== "number") || !hasVisibleFlags(message.flags, nonVisibleLogMessageFlags)
        || !Array.isArray(message.attachments) || message.attachments.length > maxAttachments) return [];

    const images: Image[] = [];
    const ids = new Set<string>();
    for (const attachment of message.attachments as Attachment[]) {
        if (!attachment || !isSnowflake(attachment.id) || ids.has(attachment.id)) return [];
        ids.add(attachment.id);
        const { filename, width, height, content_type } = attachment;
        if (!isVisibleAttachment(attachment) || filename.length > 128 || /[\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u.test(filename)
            || !hasDimension(width) || !hasDimension(height) || !imageExtension.test(filename)
            || (content_type !== undefined && (typeof content_type !== "string" || !imageType.test(content_type)))) continue;
        const address = originalUrl(attachment.url, scope.channel, attachment)
            ?? originalUrl(attachment.proxy_url, scope.channel, attachment);
        if (address) images.push({ id: attachment.id, label: filename, address, width, height });
    }
    return images;
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.account === right?.account && left.channel === right.channel && left.guild === right.guild && left.message === right.message;
}

function sameImage(left: Image, right: Image) {
    return left.id === right.id && left.label === right.label && left.width === right.width && left.height === right.height;
}

export function registerUncompressedImages(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, discord, gateway } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addMessageAction !== "function" || typeof ui.openUrl !== "function"
        || typeof discord?.getForForeground !== "function" || typeof host.on !== "function"
        || gateway?.messageUpdate == null || gateway.messageDelete == null || gateway.messageDeleteBulk == null
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;

    const place = ui.currentPlace.bind(ui);
    const choose = ui.choose?.bind(ui);
    const openUrl = ui.openUrl.bind(ui);
    const get = discord.getForForeground.bind(discord);
    let active = true;
    let currentUserId: string | undefined;
    let offered: Selection | undefined;
    let pending: Scope | undefined;
    const settings = host.settings.define({
        uncompressedImagesEnabled: {
            type: "switch", title: "Ouvrir les images originales depuis le menu des messages", default: defaults.enabled === true,
            onChange: invalidate
        }
    });

    function invalidate() {
        offered = undefined;
        pending = undefined;
    }

    function foreground(message: string): Scope | undefined {
        if (!active || settings.uncompressedImagesEnabled !== true || !isSnowflake(message)) return;
        try {
            const { currentUserId: account, channelId: channel, guildId: guild } = place();
            if (isSnowflake(account) && isSnowflake(channel) && (guild === null || isSnowflake(guild))
                && (currentUserId === undefined || currentUserId === account)) return { account, channel, guild, message };
        } catch { }
    }

    function select(context: MessageContext): Selection | undefined {
        const scope = foreground(context.messageId);
        if (!scope || context.currentUserId !== scope.account || context.channelId !== scope.channel
            || (context.guildId != null && context.guildId !== scope.guild)) return;
        const images = imagesFrom(scope, context.message);
        if (images.length === 1 || (images.length > 1 && choose)) return { scope, images };
    }

    function changed(change: Change) {
        const matches = (scope: Scope | undefined) => scope && change?.channel_id === scope.channel
            && (change.guild_id == null || change.guild_id === scope.guild)
            && (change.id === scope.message || (Array.isArray(change.ids)
                && (change.ids.length > 100 || change.ids.includes(scope.message))));
        if (matches(offered?.scope)) offered = undefined;
        if (matches(pending)) pending = undefined;
    }

    async function open({ scope, images }: Selection) {
        pending = scope;
        const current = () => pending === scope && sameScope(scope, foreground(scope.message));
        const notify = (text: string) => { try { ui.toast?.(text); } catch { } };
        try {
            const index = images.length === 1 ? 0 : await choose?.({ title: "Ouvrir l’image originale", options: images.map(image => image.label) });
            const selected = index !== undefined && Number.isSafeInteger(index) ? images[index] : undefined;
            if (!selected || !current()) return;

            // Refresh the signature only after a click on the visible attachment. The list and
            // its picker stay local, and the same foreground account performs this exact read.
            const result = await get(scope.account, `/channels/${scope.channel}/messages/${scope.message}`);
            if (!current()) return;
            const text = result.ok && result.status === 200 ? result.text() : "";
            const verified = text && text.length <= maxMessageJson
                ? imagesFrom(scope, JSON.parse(text)).find(image => sameImage(selected, image)) : undefined;
            if (!current()) return;
            if (verified) openUrl(verified.address);
            else notify("Cette image du message n’est plus disponible.");
        } catch {
            if (current()) notify("Impossible d’ouvrir l’image originale.");
        } finally {
            if (pending === scope) pending = undefined;
        }
    }

    const removeAction = ui.addMessageAction({
        label: "Ouvrir l’image originale",
        visible(context) {
            offered = select(context);
            return offered !== undefined;
        },
        onPress(context) {
            const request = offered;
            offered = undefined;
            const clicked = select(context);
            if (!request || !clicked || pending || !sameScope(request.scope, clicked.scope)
                || request.images.length !== clicked.images.length
                || request.images.some((image, index) => !sameImage(image, clicked.images[index]))) return;
            void open(clicked);
        }
    });
    host.on(gateway.messageUpdate, changed);
    host.on(gateway.messageDelete, changed);
    host.on(gateway.messageDeleteBulk, changed);
    host.onAccountSwitch(userId => {
        currentUserId = userId;
        invalidate();
    });
    host.onUnload(() => {
        if (!active) return;
        active = false;
        invalidate();
        removeAction?.();
    });

    return {
        title: "Images originales",
        description: "Ouvre une image jointe dans sa taille d’origine depuis le menu du message."
    };
}
