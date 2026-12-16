/* SPDX-License-Identifier: GPL-3.0-or-later */

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { type GuildEmojiFormat, type GuildStickerFormat } from "./expression-preview-clone.mts";
import { isGif } from "./save-profile-media.mts";

const { inspectBytes } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
const maxEdge = 1024;
const maxChunks = 4096;
const maxFrames = 512;
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const guildStickerEdge = 320;
const stickerAnimationSeconds = 5;

export type ExpressionMedia = "webp" | "animated-webp" | "png" | "apng" | "gif";

function dimensions(width: number, height: number) {
    return width >= 1 && width <= maxEdge && height >= 1 && height <= maxEdge;
}

function tag(bytes: Uint8Array, offset: number) {
    return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

function apng(bytes: Uint8Array, view: DataView, guildSticker = false) {
    if (bytes.length < 65 || !pngSignature.every((byte, index) => byte === bytes[index])
        || view.getUint32(8) !== 13 || tag(bytes, 12) !== "IHDR") return false;
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (!dimensions(width, height) || (guildSticker && (width !== guildStickerEdge || height !== guildStickerEdge))) return false;
    let declaredFrames = 0;
    let frames = 0;
    let sequence = 0;
    let seconds = 0;
    let data = false;
    for (let offset = 33, chunks = 0; offset + 12 <= bytes.length && chunks < maxChunks; chunks++) {
        const size = view.getUint32(offset);
        if (size > bytes.length - offset - 12) return false;
        const type = tag(bytes, offset + 4);
        const start = offset + 8;
        offset += size + 12;
        if (type === "acTL") {
            if (declaredFrames || data || size !== 8) return false;
            declaredFrames = view.getUint32(start);
            if (declaredFrames < 1 || declaredFrames > maxFrames) return false;
        } else if (type === "fcTL") {
            if (!declaredFrames || size !== 26 || view.getUint32(start) !== sequence++) return false;
            const frameWidth = view.getUint32(start + 4);
            const frameHeight = view.getUint32(start + 8);
            if (!dimensions(frameWidth, frameHeight) || view.getUint32(start + 12) + frameWidth > width
                || view.getUint32(start + 16) + frameHeight > height || ++frames > declaredFrames) return false;
            if (guildSticker) {
                seconds += view.getUint16(start + 20) / (view.getUint16(start + 22) || 100);
                if (seconds > stickerAnimationSeconds + 1e-10) return false;
            }
        } else if (type === "fdAT") {
            if (!frames || size <= 4 || view.getUint32(start) !== sequence++) return false;
        } else if (type === "IDAT") {
            if (!declaredFrames) return false;
            data ||= size > 0;
        } else if (type === "IEND") {
            return size === 0 && offset === bytes.length && data && declaredFrames > 0 && frames === declaredFrames;
        }
    }
    return false;
}

function animatedWebp(bytes: Uint8Array, view: DataView) {
    if (bytes.length < 38 || tag(bytes, 0) !== "RIFF" || tag(bytes, 8) !== "WEBP" || view.getUint32(4, true) + 8 !== bytes.length
        || tag(bytes, 12) !== "VP8X" || view.getUint32(16, true) !== 10 || !(bytes[20] & 2)) return false;
    const value = (at: number) => bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16;
    const width = value(24) + 1;
    const height = value(27) + 1;
    if (!dimensions(width, height)) return false;
    let animated = false;
    let frames = 0;
    let offset = 30;
    for (let chunks = 0; offset + 8 <= bytes.length && chunks < maxChunks; chunks++) {
        const size = view.getUint32(offset + 4, true);
        const data = offset + 8;
        const padded = size + size % 2;
        if (padded > bytes.length - data) return false;
        const type = tag(bytes, offset);
        if (type === "ANIM") {
            if (animated || size !== 6) return false;
            animated = true;
        } else if (type === "ANMF") {
            if (!animated || size < 25 || ++frames > maxFrames) return false;
            const frameWidth = value(data + 6) + 1;
            const frameHeight = value(data + 9) + 1;
            if (value(data) * 2 + frameWidth > width || value(data + 3) * 2 + frameHeight > height) return false;
            const frameEnd = data + size;
            let picture = false;
            for (let chunk = data + 16, subchunks = 0; chunk + 8 <= frameEnd && subchunks < 3; subchunks++) {
                const frameSize = view.getUint32(chunk + 4, true);
                const frameType = tag(bytes, chunk);
                if (!frameSize || frameSize + frameSize % 2 > frameEnd - chunk - 8) return false;
                picture ||= frameType === "VP8 " || frameType === "VP8L";
                chunk += 8 + frameSize + frameSize % 2;
                if (chunk === frameEnd && picture) break;
                if (subchunks === 2 || chunk + 8 > frameEnd) return false;
            }
            if (!picture) return false;
        }
        offset = data + padded;
    }
    return offset === bytes.length && frames > 0;
}

export function validExpressionFile(bytes: Uint8Array, format: ExpressionMedia, limit: number) {
    if (!bytes.byteLength || bytes.byteLength > limit) return false;
    if (format === "gif") return isGif(bytes, maxEdge);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (format === "apng") return apng(bytes, view);
    if (format === "animated-webp") return animatedWebp(bytes, view);
    try {
        const info = inspectBytes(bytes);
        return info.mime === `image/${format}` && dimensions(info.width, info.height)
            && (format !== "png" || (tag(bytes, bytes.length - 8) === "IEND" && view.getUint32(bytes.length - 12) === 0));
    } catch { return false; }
}

export const guildEmojiFileLimit = 256 * 1024;
export const guildStickerFileLimit = 512 * 1024;
const guildEmojiEdge = 128;

function staticPng(bytes: Uint8Array, fits: (width: number, height: number) => boolean) {
    try {
        const info = inspectBytes(bytes);
        if (info.mime !== "image/png" || !fits(info.width, info.height)) return false;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let imageData = false;
        for (let offset = 8; offset + 12 <= bytes.length;) {
            const length = view.getUint32(offset);
            if (length > bytes.length - offset - 12) return false;
            const type = tag(bytes, offset + 4);
            offset += length + 12;
            if (type === "IDAT" && length > 0) imageData = true;
            if (type === "IEND") return imageData && length === 0 && offset === bytes.length;
        }
    } catch { }
    return false;
}

export function validGuildEmojiImage(bytes: Uint8Array, format: GuildEmojiFormat) {
    if (!bytes.length || bytes.length > guildEmojiFileLimit) return false;
    if (format === "gif") return isGif(bytes, guildEmojiEdge, 2);
    return staticPng(bytes, (width, height) => width <= guildEmojiEdge && height <= guildEmojiEdge);
}

function stickerGif(bytes: Uint8Array, view: DataView) {
    if (!isGif(bytes, guildStickerEdge) || view.getUint16(6, true) !== guildStickerEdge
        || view.getUint16(8, true) !== guildStickerEdge) return false;

    // The GIF parser has already checked each image, color table, and sub-block boundary.
    const colorTable = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
    let offset = 13 + colorTable(bytes[10]);
    let centiseconds = 0;
    let delay: number | undefined;
    while (offset < bytes.length) {
        const block = bytes[offset++];
        if (block === 0x3b) return delay === undefined && centiseconds <= stickerAnimationSeconds * 100;
        if (block === 0x21) {
            const extension = bytes[offset++];
            if (extension === 0xf9) {
                if (delay !== undefined || bytes[offset] !== 4 || bytes[offset + 5] !== 0) return false;
                delay = view.getUint16(offset + 2, true);
            } else if (extension === 0x01) {
                centiseconds += delay ?? 0;
                delay = undefined;
            }
        } else {
            centiseconds += delay ?? 0;
            delay = undefined;
            offset += 10 + colorTable(bytes[offset + 8]);
        }
        if (centiseconds > stickerAnimationSeconds * 100) return false;
        for (let size = bytes[offset++]; size; size = bytes[offset++]) offset += size;
    }
    return false;
}

export function validGuildStickerImage(bytes: Uint8Array, format: GuildStickerFormat) {
    if (!bytes.length || bytes.length > guildStickerFileLimit) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (format === "gif") return stickerGif(bytes, view);
    if (format === "apng") return apng(bytes, view, true);
    return staticPng(bytes, (width, height) => width === guildStickerEdge && height === guildStickerEdge);
}

export function expressionFilename(kind: "emoji" | "sticker", name: string, id: string, format: ExpressionMedia) {
    const safe = name.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 40);
    const extension = format === "animated-webp" ? "webp" : format === "apng" ? "png" : format;
    return `${kind}${safe ? "-" + safe : ""}-${id}.${extension}`;
}
