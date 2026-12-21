/*
 * Midnightcord local PNG crop for UnlockedAvatarZoom.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Unzlib, Zlib } from "fflate";

export const maxAvatarFile = 1024 * 1024;
const signature = [137, 80, 78, 71, 13, 10, 26, 10];
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
});
type Pause = () => Promise<void>;
export type AvatarImage = { width: number; height: number; channels: number; color: number; rows: Uint8Array; };
export type Frame = { zoom: number; horizontal: number; vertical: number; };

function crc(data: Uint8Array) {
    let value = 0xffffffff;
    for (let i = 0; i < data.length; i++) value = crcTable[(value ^ data[i]) & 255] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
}

function paeth(left: number, above: number, corner: number) {
    const a = Math.abs(above - corner);
    const b = Math.abs(left - corner);
    const c = Math.abs(left + above - 2 * corner);
    return a <= b && a <= c ? left : b <= c ? above : corner;
}

function requirePng(ok: boolean): asserts ok {
    if (!ok) throw new Error("Invalid or unsupported avatar PNG");
}

export async function decodeAvatarPng(data: Uint8Array, pause: Pause): Promise<AvatarImage> {
    requirePng(data.length <= maxAvatarFile && data.length >= 57 && signature.every((v, i) => data[i] === v));
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const width = view.getUint32(16), height = view.getUint32(20), color = data[25];
    const channels = color === 6 ? 4 : color === 2 ? 3 : color === 4 ? 2 : color === 0 ? 1 : 0;
    requirePng(width > 0 && height > 0 && width <= 4096 && height <= 4096 && width * height <= 1024 * 1024
        && channels !== 0 && data[24] === 8 && !data[26] && !data[27] && !data[28]);
    const compressed = new Uint8Array(data.length);
    const stride = width * channels + 1;
    const rows = new Uint8Array(stride * height);
    let used = 0, end = false, chunks = 0, afterImage = false;
    try {
        for (let start = 8; start < data.length;) {
            requirePng(start + 12 <= data.length && ++chunks <= 2048);
            const size = view.getUint32(start), next = start + size + 12;
            requirePng(next <= data.length && view.getUint32(next - 4) === crc(data.subarray(start + 4, next - 4)));
            const tag = String.fromCharCode(...data.subarray(start + 4, start + 8));
            if (start === 8) requirePng(tag === "IHDR" && size === 13);
            else if (tag === "IDAT") {
                requirePng(!afterImage);
                compressed.set(data.subarray(start + 8, next - 4), used);
                used += size;
            } else if (tag === "IEND") {
                requirePng(size === 0 && next === data.length);
                end = true;
            } else {
                // Refuse animation, keyed transparency and unknown critical chunks. Strip ancillary metadata.
                requirePng(/^[a-z][A-Za-z]{3}$/u.test(tag) && !["acTL", "fcTL", "fdAT", "tRNS"].includes(tag));
                if (used) afterImage = true;
            }
            start = next;
        }
        requirePng(end && used >= 6);
        await pause();
        let count = 0, a = 1, b = 0;
        const decoder = new Unzlib(chunk => {
            requirePng(count + chunk.length <= rows.length);
            rows.set(chunk, count);
            count += chunk.length;
            for (let i = 0; i < chunk.length; i++) {
                a = (a + chunk[i]) % 65521;
                b = (b + a) % 65521;
            }
        });
        // Bound each expansion and yield between blocks to stay inside the desktop JS time budget.
        let checkpoint = 0;
        for (let start = 0; start < used; start += 256) {
            const next = Math.min(used, start + 256);
            decoder.push(compressed.subarray(start, next), next === used);
            if (count - checkpoint >= 65536 || next % 65536 === 0) {
                await pause();
                checkpoint = count;
            }
        }
        requirePng(count === rows.length && new DataView(compressed.buffer).getUint32(used - 4) === b * 65536 + a);
        checkpoint = 0;
        for (let y = 0, offset = 0; y < height; y++, offset += stride) {
            const filter = rows[offset];
            requirePng(filter <= 4);
            rows[offset] = 0;
            if (filter !== 0) {
                for (let i = offset + 1; i < offset + stride; i++) {
                    const left = i > offset + channels ? rows[i - channels] : 0;
                    const above = y ? rows[i - stride] : 0;
                    const corner = y && i > offset + channels ? rows[i - stride - channels] : 0;
                    rows[i] += filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >>> 1
                        : paeth(left, above, corner);
                }
            }
            if (offset >= checkpoint) {
                await pause();
                checkpoint = offset + 131072;
            }
        }
        return { width, height, channels, color, rows };
    } catch (error) {
        rows.fill(0);
        throw error;
    } finally { compressed.fill(0); }
}

export function avatarBounds(image: AvatarImage, frame: Frame) {
    const { width, height } = image;
    const { zoom, horizontal, vertical } = frame;
    requirePng(Number.isInteger(zoom) && zoom >= 1 && zoom <= 16
        && Number.isInteger(horizontal) && horizontal >= 0 && horizontal <= 10
        && Number.isInteger(vertical) && vertical >= 0 && vertical <= 10);
    const size = Math.max(1, Math.floor(Math.min(width, height) / zoom));
    return { size, x: Math.round((width - size) * horizontal / 10), y: Math.round((height - size) * vertical / 10) };
}

function chunk(output: Uint8Array, offset: number, tag: string, payload: Uint8Array) {
    const view = new DataView(output.buffer);
    view.setUint32(offset, payload.length);
    for (let i = 0; i < 4; i++) output[offset + 4 + i] = tag.charCodeAt(i);
    output.set(payload, offset + 8);
    const end = offset + 8 + payload.length;
    view.setUint32(end, crc(output.subarray(offset + 4, end)));
    return end + 4;
}

export async function cropAvatarPng(image: AvatarImage, frame: Frame, pause: Pause) {
    const { x, y, size } = avatarBounds(image, frame);
    const { width, channels, rows } = image;
    const stride = size * channels + 1;
    const blockRows = Math.max(1, Math.floor(65536 / stride));
    const pixels = new Uint8Array(Math.min(size, blockRows) * stride);
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, size);
    view.setUint32(4, size);
    header.set([8, image.color], 8);
    const blocks: Uint8Array[] = [];
    const encoder = new Zlib({ level: 1 }, part => { if (part.length) blocks.push(part); });
    try {
        for (let row = 0; row < size; row++) {
            const start = (y + row) * (width * channels + 1) + x * channels + 1;
            const index = row % blockRows;
            pixels.set(rows.subarray(start, start + stride - 1), index * stride + 1);
            const last = row === size - 1;
            if (last || index === blockRows - 1) {
                encoder.push(pixels.subarray(0, (index + 1) * stride), last);
                if (!last) await pause();
            }
        }
        const output = new Uint8Array(blocks.reduce((length, part) => length + part.length + 12, 45));
        output.set(signature);
        let end = chunk(output, 8, "IHDR", header);
        for (const part of blocks) end = chunk(output, end, "IDAT", part);
        chunk(output, end, "IEND", new Uint8Array());
        return output;
    } finally {
        pixels.fill(0);
        for (const part of blocks) part.fill(0);
    }
}
