/* SPDX-License-Identifier: GPL-3.0-or-later */

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";

const { inspectBytes } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
export const maxGifConversionBytes = 8 * 1024 * 1024;
export const maxGifOutputEdge = 512;
export const maxGifVideoEdge = 320;
export const maxGifVideoSeconds = 15;
export const maxGifVideoFrames = 150;
export const gifConversionPort = 43922;
export const gifConversionRoute = "/v1/gif";
export const gifConversionCode = /^mcg1\.[A-Za-z0-9_-]{43}(?![\s\S])/;
export const gifConversionJob = /^[a-f0-9]{32}(?![\s\S])/;

function matches(bytes: Uint8Array, value: string, offset = 0) {
    return [...value].every((letter, index) => bytes[offset + index] === letter.charCodeAt(0));
}

export function gifConversionInput(bytes: Uint8Array) {
    if (!bytes.length || bytes.length > maxGifConversionBytes) throw new RangeError("Fichier hors limites.");
    if (bytes.length >= 16 && matches(bytes, "ftyp", 4)) return "video/mp4";
    if (bytes.length >= 16 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
    return inspectBytes(bytes).mime;
}

export function gifConversionName(input: string) {
    const name = input.split(/[\\/]/).at(-1)?.replace(/\.[^.]*$/, "")
        .slice(0, 100)
        .replace(/[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF<>:"/\\|?*]/gu, "_")
        .replace(/[. ]+$/g, "").replace(/^[. ]+/g, "");
    return (name || "conversion") + "-converti.gif";
}

export function inspectConvertedGif(bytes: Uint8Array) {
    if (bytes.length < 15 || bytes.length > maxGifConversionBytes || !matches(bytes, "GIF89a")) return;
    const number = (offset: number) => bytes[offset] + bytes[offset + 1] * 256;
    const width = number(6);
    const height = number(8);
    if (!width || !height || width > maxGifOutputEdge || height > maxGifOutputEdge) return;
    const colorBytes = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
    let offset = 13 + colorBytes(bytes[10]);
    let frames = 0;
    let durationMs = 0;
    let delay: number | undefined;

    function skipBlocks() {
        while (offset < bytes.length) {
            const length = bytes[offset++];
            if (!length) return true;
            offset += length;
        }
        return false;
    }

    while (offset < bytes.length) {
        const tag = bytes[offset++];
        if (tag === 0x3b) {
            if (offset === bytes.length && frames && delay === undefined && (frames === 1 || durationMs > 0)) {
                return { width, height, frames, durationMs };
            }
            return;
        }
        if (tag === 0x21) {
            const label = bytes[offset++];
            if (label === 0xf9) {
                if (offset + 6 > bytes.length || bytes[offset] !== 4 || bytes[offset + 5] || delay !== undefined) return;
                delay = number(offset + 2) * 10;
                offset += 6;
            } else if (label === 0xff && bytes[offset] === 11 && matches(bytes, "NETSCAPE2.0", offset + 1)) {
                offset += 12;
                if (!skipBlocks()) return;
            } else return;
            continue;
        }
        if (tag !== 0x2c || offset + 9 > bytes.length || ++frames > maxGifVideoFrames) return;
        const frameWidth = number(offset + 4);
        const frameHeight = number(offset + 6);
        if (!frameWidth || !frameHeight || number(offset) + frameWidth > width || number(offset + 2) + frameHeight > height) return;
        offset += 9 + colorBytes(bytes[offset + 8]);
        if (offset + 2 > bytes.length || bytes[offset] < 2 || bytes[offset++] > 8 || !bytes[offset] || !skipBlocks()) return;
        durationMs += delay ?? 0;
        delay = undefined;
        if (durationMs > maxGifVideoSeconds * 1_000) return;
    }
}
