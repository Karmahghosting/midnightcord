/* Validation of an image attached to the message selected in Discord. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { isSnowflake } from "./portable-settings.mjs";
import { type Attachment, hasVisibleMessageFlags, isVisibleAttachment, originalUrl } from "./uncompressed-images.mts";

type Mime = "image/png" | "image/jpeg" | "image/gif";
export type ImageMessageScope = { channel: string; guild: string | null; message: string; };
export type DiscordImageReply = { status: number; ok: boolean; text(): string; };
export type DiscordImageCandidate = { id: string; url: string; filename: string; mime: Mime; size: number; width: number; height: number; };
type ImageLimits = { maxBytes: number; maxDimension: number; gifs?: true; };

const { inspectBytes } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
const maxPixels = 16_000_000;

function object(input: unknown): Record<string, unknown> | undefined {
    if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
}

function metadata(value: unknown, channel: string, { maxBytes, maxDimension, gifs }: ImageLimits): DiscordImageCandidate | undefined {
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
    if (!mime || (mime === "image/gif" && !gifs) || (content_type !== undefined && content_type !== mime)) return;
    const original = originalUrl(url, channel, row);
    // Validate as the same original attachment. Pass the original URL unchanged so its signature
    // and expiry keep working; a representation resized by the CDN is a different file.
    if (!original || original !== url.replace(/^https:\/\/media\.discordapp\.net\//, "https://cdn.discordapp.com/").replace(/&$/, "")) return;
    return { id, url, filename, mime, size, width, height };
}

export function readDiscordAttachedImages(input: unknown, scope: ImageMessageScope, limits: ImageLimits) {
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
        const image = metadata(attachment, scope.channel, limits);
        if (image) images.push(image);
    }
    return images;
}

export function sameDiscordImage(left: DiscordImageCandidate, right: DiscordImageCandidate | undefined) {
    return left.url === right?.url && sameDiscordImageMetadata(left, right);
}

export function sameDiscordImageMetadata(left: DiscordImageCandidate, right: DiscordImageCandidate | undefined) {
    return left.id === right?.id && left.filename === right.filename && left.mime === right.mime
        && left.size === right.size && left.width === right.width && left.height === right.height;
}

export function parseDiscordImageReply(response: DiscordImageReply, maxLength = 524_288) {
    if (!response.ok || response.status !== 200) return;
    const text = response.text();
    if (typeof text !== "string" || text.length > maxLength) return;
    try { return object(JSON.parse(text)); } catch { }
}

export function matchesDiscordImage(image: DiscordImageCandidate, bytes: Uint8Array, maxBytes: number) {
    if (bytes.byteLength !== image.size || bytes.byteLength > maxBytes) return false;
    if (image.mime === "image/gif") {
        if (bytes.byteLength < 14 || bytes.at(-1) !== 0x3b) return false;
        const signature = String.fromCharCode(...bytes.subarray(0, 6));
        if (signature !== "GIF87a" && signature !== "GIF89a") return false;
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
