/*
 * Midnightcord port of the FastPFP avatar and banner actions.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64 } from "@scure/base";

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { isSnowflake } from "./portable-settings.mjs";
import { maxProfileSetsImageBytes, validateProfileSetsImage } from "./profile-sets-import.mts";
import { safeProfileName } from "./save-profile-fields.mts";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
type Context = Place & { messageId: string; message?: unknown; };
type Scope = { account: string; channel: string; guild: string | null; message: string; };
type Response = { status: number; ok: boolean; text(): string; };
type Mime = "image/png" | "image/jpeg" | "image/gif";
type Destination = "avatar" | "banner";
type Candidate = { id: string; url: string; filename: string; mime: Mime; size: number; width: number; height: number; };
type Selection = { scope: Scope; images: Candidate[]; };

interface Host {
    discord?: {
        getForForeground?(account: string, path: string): Promise<Response>;
        patchForForeground?(account: string, path: string, body: { avatar?: string; banner?: string; }): Promise<Response>;
    };
    fetchBytes?(url: string, options: { maxBytes: number; }): Promise<{ status: number; body: Uint8Array; }>;
    settings: { define(schema: { fastPfpEnabled: {
        type: "switch"; title: string; default: boolean; onChange(): void;
    }; }): { readonly fastPfpEnabled: boolean; }; };
    ui: {
        currentPlace?(): Place;
        addMessageAction?(options: {
            label: string; visible(context: Context): boolean; onPress(context: Context): void;
        }): () => void;
        choose?(options: { title: string; message?: string; options: (string | { label: string; danger?: boolean; })[]; }): Promise<number>;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const { inspectBytes } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
const label = "Utiliser une image sur mon profil";
const noSource = "Cette image du message n’est plus disponible.";
const noImage = "Impossible de vérifier l’image PNG, JPEG ou GIF sélectionnée.";
const noUpdate = "Discord n’a pas confirmé le changement d’image du profil.";
const profilePath = "/users/@me";
const imageHash = /^[a-f0-9]{32}(?![\s\S])/u;
const gifHash = /^(?:a_)?[a-f0-9]{32}(?![\s\S])/u;
// Base64 plus the JSON envelope must fit Sunbird's 256 KiB PATCH body limit.
const maxBytes = maxProfileSetsImageBytes;
const maxPixels = 16_000_000;
const maxDimension = 4096;

function object(input: unknown): Record<string, unknown> | undefined {
    if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
}

function metadata(value: unknown, channel: string): Candidate | undefined {
    const row = object(value) as (Attachment & { size?: unknown; }) | undefined;
    if (!row || !isVisibleAttachment(row) || row.filename.length > 128
        || /[\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u.test(row.filename)) return;
    const { id, filename, content_type, url, size, width, height } = row;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 12 || size > maxBytes
        || typeof width !== "number" || !Number.isInteger(width) || width < 1 || width > maxDimension
        || typeof height !== "number" || !Number.isInteger(height) || height < 1 || height > maxDimension
        || width * height > maxPixels) return;
    const mime = /\.gif$/i.test(filename) ? "image/gif"
        : /\.png$/i.test(filename) ? "image/png" : /\.jpe?g$/i.test(filename) ? "image/jpeg" : undefined;
    if (!mime || (content_type !== undefined && content_type !== mime)) return;
    const original = originalUrl(url, channel, row);
    // Validate as the same original attachment. Pass the original URL unchanged so its signature
    // and expiry keep working; a representation resized by the CDN is a different file.
    if (!original || original !== url.replace(/^https:\/\/media\.discordapp\.net\//, "https://cdn.discordapp.com/").replace(/&$/, "")) return;
    return { id, url, filename, mime, size, width, height };
}

function attachments(input: unknown, scope: Scope) {
    const message = object(input);
    if (!message || message.id !== scope.message || message.channel_id !== scope.channel
        || (message.guild_id != null && message.guild_id !== scope.guild)
        || (message.type !== undefined && message.type !== 0 && message.type !== 19)
        || message.deleted === true || message.deleted_at != null || message.redacted === true
        || (message.flags !== undefined && typeof message.flags !== "number") || !hasVisibleMessageFlags(message.flags)
        || !Array.isArray(message.attachments) || message.attachments.length > 25) return [];
    const ids = new Set<string>();
    const images = [];
    for (const attachment of message.attachments) {
        const entry = object(attachment);
        if (!entry || !isSnowflake(entry.id) || ids.has(entry.id)) return [];
        ids.add(entry.id);
        const image = metadata(attachment, scope.channel);
        if (image) images.push(image);
    }
    return images;
}

function sameScope(left: Scope, right: Scope | undefined) {
    return left.account === right?.account && left.channel === right.channel && left.guild === right.guild && left.message === right.message;
}

function sameImage(left: Candidate, right: Candidate | undefined) {
    return left.id === right?.id && left.url === right.url && left.filename === right.filename && left.mime === right.mime
        && left.size === right.size && left.width === right.width && left.height === right.height;
}

function parse(response: Response, maxLength: number) {
    if (!response.ok || response.status !== 200) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > maxLength) return;
    try { return object(JSON.parse(text)); } catch { }
}

function matchesImage(image: Candidate, bytes: Uint8Array) {
    if (bytes.byteLength !== image.size || bytes.byteLength > maxBytes) return false;
    if (image.mime === "image/gif") {
        const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return header.getUint16(6, true) === image.width && header.getUint16(8, true) === image.height;
    }
    try {
        const details = inspectBytes(bytes);
        if (details.mime !== image.mime || details.width !== image.width || details.height !== image.height) return false;
        if (image.mime === "image/jpeg") return bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
        return bytes.byteLength >= 45 && String.fromCharCode(...bytes.subarray(-8, -4)) === "IEND";
    } catch { return false; }
}

export function registerFastPfp(host: Host) {
    const { discord, ui } = host;
    if (typeof discord?.getForForeground !== "function" || typeof discord.patchForForeground !== "function"
        || typeof host.fetchBytes !== "function" || typeof ui.currentPlace !== "function"
        || typeof ui.addMessageAction !== "function" || typeof ui.choose !== "function" || typeof ui.toast !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const get = discord.getForForeground.bind(discord);
    const patch = discord.patchForForeground.bind(discord);
    const read = host.fetchBytes.bind(host);
    const getPlace = ui.currentPlace.bind(ui);
    const choose = ui.choose.bind(ui);
    const toast = ui.toast.bind(ui);
    let loaded = true;
    let trackedAccount: string | null | undefined;
    let offered: Selection | undefined;
    let pending: Scope | undefined;
    let updating: Scope | undefined;
    const settings = host.settings.define({
        fastPfpEnabled: { type: "switch", default: false, title: "Utiliser une image de message comme avatar ou bannière", onChange: invalidate }
    });

    function invalidate() { offered = undefined; pending = undefined; }

    function foreground(message: string): Scope | undefined {
        if (!loaded || settings.fastPfpEnabled !== true || !isSnowflake(message)) return;
        try {
            const { currentUserId: account, channelId: channel, guildId: guild } = getPlace();
            if (isSnowflake(account) && isSnowflake(channel) && (guild == null || isSnowflake(guild))
                && (trackedAccount === undefined || trackedAccount === account)) return { account, channel, guild: guild ?? null, message };
        } catch { }
    }

    function selected(context: Context): Selection | undefined {
        const scope = foreground(context.messageId);
        if (!scope || context.channelId !== scope.channel || context.currentUserId !== scope.account
            || (context.guildId != null && context.guildId !== scope.guild)) return;
        const images = attachments(context.message, scope);
        if (images.length) return { scope, images };
    }

    function notice(text: string) { try { toast(text); } catch { } }

    async function apply({ scope, images }: Selection) {
        const current = () => pending === scope && sameScope(scope, foreground(scope.message));
        let bytes: Uint8Array | undefined;
        try {
            const names = images.map((image, index) => {
                const name = safeProfileName(image.filename) ?? "Image";
                return images.length === 1 ? name : `${index + 1}. ${name}`;
            });
            const choice = images.length === 1 ? 0 : await choose({ title: "Choisir l’image", options: names });
            if (!current() || !Number.isInteger(choice) || choice < 0 || choice >= images.length) return;
            const image = images[choice];
            const destination = await choose({ title: label,
                message: `L’image « ${names[choice]} » sera visible sur ton profil Discord global. Choisis l’image de profil à remplacer.`,
                options: [{ label: "Remplacer mon avatar", danger: true }, { label: "Remplacer ma bannière", danger: true }, "Annuler"]
            });
            if (!current() || (destination !== 0 && destination !== 1)) return;
            const field: Destination = destination === 0 ? "avatar" : "banner";
            const path = `/channels/${scope.channel}/messages/${scope.message}`;
            const initial = await get(scope.account, path);
            if (!current()) return;
            if (!attachments(parse(initial, 524_288), scope).some(file => sameImage(image, file))) return notice(noSource);
            const file = await read(image.url, { maxBytes: image.size });
            if (file.body instanceof Uint8Array) bytes = file.body;
            if (!current()) return;
            if (file.status !== 200 || !bytes || !matchesImage(image, bytes)) return notice(noImage);
            const value = `data:${image.mime};base64,${base64.encode(bytes)}`;
            if (image.mime === "image/gif" && !validateProfileSetsImage(value)) return notice(noImage);
            const latest = await get(scope.account, path);
            if (!current()) return;
            if (!attachments(parse(latest, 524_288), scope).some(file => sameImage(image, file))) return notice(noSource);
            bytes.fill(0);
            updating = scope;
            const updated = await patch(scope.account, profilePath, { [field]: value });
            if (!current()) return;
            if (updated.status === 429) return notice("Discord limite les changements de profil. Réessaie dans un moment.");
            const profile = parse(updated, 65_536);
            const hash = profile?.[field];
            const expectedHash = image.mime === "image/gif" ? gifHash : imageHash;
            if (profile?.id !== scope.account || typeof hash !== "string" || !expectedHash.test(hash)) return notice(noUpdate);
            notice(field === "avatar" ? "Avatar mis à jour." : "Bannière mise à jour.");
        } catch {
            if (current()) notice(updating === scope ? noUpdate : noImage);
        } finally {
            bytes?.fill(0);
            if (pending === scope) pending = undefined;
            if (updating === scope) updating = undefined;
        }
    }

    const removeAction = ui.addMessageAction({
        label,
        visible(context) {
            offered = selected(context);
            return offered !== undefined;
        },
        onPress(context) {
            const request = offered;
            offered = undefined;
            const clicked = selected(context);
            if (!request || !clicked || !sameScope(request.scope, clicked.scope) || pending || updating
                || request.images.length !== clicked.images.length
                || !request.images.every((image, index) => sameImage(image, clicked.images[index]))) return;
            pending = request.scope;
            void apply(request);
        }
    });
    host.onAccountSwitch(account => { trackedAccount = account; invalidate(); });
    host.onUnload(() => { loaded = false; invalidate(); try { removeAction(); } catch { } });
}
