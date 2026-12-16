/* SPDX-License-Identifier: GPL-3.0-or-later */

import { Zip, ZipPassThrough } from "fflate";

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { isSnowflake } from "./portable-settings.mjs";
import { encodeProfileSetsImage, maxProfileSetsImageBytes } from "./profile-sets-import.mts";
import { profileExportBytes, type ProfileFields } from "./save-profile-fields.mts";

const { inspectBytes } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
const imageSize = 1024;
const restorableImageSize = 128;
const imageBudget = 7 * 1024 * 1024;
const maxArchiveBytes = 8 * 1024 * 1024;
const maxChunk = 128 * 1024;
const maxGifSubBlocks = 32_768;
const avatarHash = /^(?:a_)?[0-9a-f]{32}(?![\s\S])/u;
const archiveTime = new Date(1980, 0, 1);

type Current = () => boolean;
type Sleep = (milliseconds: number) => Promise<void>;
export type ProfileByteReader = (url: string, options: { maxBytes: number; }) => Promise<{ status: number; body: Uint8Array; }>;
type ProfileImage = { filename: string; url: string; format: "gif" | "png"; };

export function profileImages(account: string, profile: ProfileFields, supportsBanner: boolean, restorable = false) {
    if (!isSnowflake(account)) return [];
    const images: ProfileImage[] = [];
    const size = restorable ? restorableImageSize : imageSize;
    function add(hash: string | null | undefined, segment: "avatars" | "banners", basename: string) {
        if (typeof hash !== "string" || !avatarHash.test(hash)) return;
        const format = hash.startsWith("a_") ? "gif" : "png";
        images.push({
            format, filename: basename + "." + format,
            url: "https://cdn.discordapp.com/" + segment + "/" + account + "/" + hash + "." + format + "?size=" + size
        });
    }
    add(profile.avatarHash, "avatars", "avatar");
    if (supportsBanner) add(profile.bannerHash, "banners", "banniere");
    return images;
}

export function isGif(bytes: Uint8Array, maxEdge: number, minimumFrames = 1) {
    if (bytes.byteLength < 14 || !["GIF87a", "GIF89a"].includes(String.fromCharCode(...bytes.subarray(0, 6)))) return false;
    const value = (at: number) => bytes[at] | bytes[at + 1] << 8;
    const table = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
    const width = value(6);
    const height = value(8);
    if (!width || !height || width > maxEdge || height > maxEdge) return false;
    let offset = 13 + table(bytes[10]);
    let remainingBlocks = maxGifSubBlocks;
    let frames = 0;

    function skipSubBlocks() {
        while (offset < bytes.byteLength && remainingBlocks-- > 0) {
            const size = bytes[offset++];
            if (!size) return true;
            offset += size;
        }
        return false;
    }

    while (offset < bytes.byteLength && remainingBlocks-- > 0) {
        const tag = bytes[offset++];
        if (tag === 0x3b) return frames >= minimumFrames && offset === bytes.byteLength;
        if (tag === 0x21) {
            if (![0xf9, 0xfe, 0xff, 0x01].includes(bytes[offset++]) || !skipSubBlocks()) return false;
            continue;
        }
        if (tag !== 0x2c || offset + 9 > bytes.byteLength) return false;
        const frameWidth = value(offset + 4);
        const frameHeight = value(offset + 6);
        if (!frameWidth || !frameHeight || value(offset) + frameWidth > width || value(offset + 2) + frameHeight > height) return false;
        offset += 9 + table(bytes[offset + 8]);
        const lzwSize = bytes[offset++];
        if (lzwSize < 2 || lzwSize > 8 || !bytes[offset] || !skipSubBlocks()) return false;
        frames++;
    }
    return false;
}

function consistentImage(expected: ProfileImage["format"], bytes: Uint8Array, maxEdge: number) {
    if (bytes.byteLength === 0 || bytes.byteLength > imageBudget) return false;
    if (expected === "gif") return isGif(bytes, maxEdge);
    try {
        const result = inspectBytes(bytes);
        return result.mime === "image/png" && result.width <= maxEdge && result.height <= maxEdge;
    } catch { return false; }
}

async function buildZip(files: { filename: string; data: Uint8Array; }[], current: Current, sleep: Sleep) {
    // STORE entries: local header, data descriptor and central entry, plus both name copies.
    const expectedSize = files.reduce((total, file) => total + file.data.length + 92 + 2 * file.filename.length, 22);
    if (expectedSize > maxArchiveBytes) return;
    const archive = new Uint8Array(expectedSize);
    let offset = 0;
    let complete = false;
    let delivered = false;
    const zip = new Zip((error, chunk, last) => {
        if (error || offset + chunk.length > expectedSize) throw new Error("profile archive");
        archive.set(chunk, offset);
        offset += chunk.length;
        complete = last;
    });
    try {
        for (const { filename, data } of files) {
            if (!current()) return;
            const source = new ZipPassThrough(filename);
            source.mtime = archiveTime;
            zip.add(source);
            for (let index = 0; index < data.length; index += maxChunk) {
                if (index > 0) await sleep(1);
                if (!current()) return;
                const end = Math.min(index + maxChunk, data.length);
                source.push(data.subarray(index, end), end === data.length);
            }
        }
        zip.end();
        if (!current() || !complete || offset !== expectedSize) return;
        delivered = true;
        return archive;
    } finally {
        zip.terminate();
        if (!delivered) archive.fill(0);
    }
}

export async function profileMediaArchive(
    account: string, profile: ProfileFields, exportedAt: string, supportsBanner: boolean, read: ProfileByteReader, current: Current,
    sleep: Sleep, restorable = false
) {
    const images = profileImages(account, profile, supportsBanner, restorable);
    if (!images.length || !current()) return;
    const files: { filename: string; data: Uint8Array; }[] = [];
    let remaining = imageBudget;
    try {
        files.push({ filename: "profil.json", data: profileExportBytes({
            version: 1, source: "sunbird-current-user-cache", accountId: account, exportedAt, profile
        }) });
        for (const image of images) {
            if (!current() || remaining <= 0) return;
            const allowed = restorable ? Math.min(remaining, maxProfileSetsImageBytes) : remaining;
            const response = await read(image.url, { maxBytes: allowed });
            if (!(response.body instanceof Uint8Array)) return;
            const data = response.body;
            files.push({ filename: image.filename, data });
            if (!current() || response.status !== 200 || data.byteLength > allowed
                || !consistentImage(image.format, data, restorable ? restorableImageSize : imageSize)
                || (restorable && !encodeProfileSetsImage(data, image.format))) return;
            remaining -= data.byteLength;
        }
        return await buildZip(files, current, sleep);
    } finally {
        for (const file of files) file.data.fill(0);
    }
}
