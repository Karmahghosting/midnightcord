/* SPDX-License-Identifier: GPL-3.0-or-later */

import { base64 } from "@scure/base";

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { decodeSunbirdCloudText, encodeSunbirdText } from "./cloud-crypto.mts";
import { safeProfileName } from "./save-profile-fields.mts";

export type ProfileSetsImagePreset = { name: string; avatar?: string; banner?: string; };
export const maxProfileSetsFileBytes = 4 * 1024 * 1024;
export const maxProfileSetsImageBytes = 190 * 1024;
export const maxProfileSetsPresets = 8;

const { inspectBytes, checkDimensions, MAX_OUTPUT_EDGE } =
    (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
export const maxProfileSetsNameLength = 64;
const maxEncodedBytes = Math.ceil(maxProfileSetsImageBytes / 3) * 4;
const prefixes = [
    { mime: "image/png", prefix: "data:image/png;base64," },
    { mime: "image/jpeg", prefix: "data:image/jpeg;base64," },
    { mime: "image/gif", prefix: "data:image/gif;base64," }
] as const;
const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pngEnd = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
const jpegHeader = [0xff, 0xd8, 0xff];
const jpegEnd = [0xff, 0xd9];
const gifHeader = [0x47, 0x49, 0x46, 0x38];
const defaultAvatar = /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png(?:\?size=(?:16|32|64|128|256|512|1024|2048|4096))?(?![\s\S])/;
const urlLike = /[a-z][a-z\d+.-]*:\/\/|\bwww\.|(?:^|\s)(?:https?|ftp|file|discord|data|javascript|mailto|tel):/iu;
const deviceCode = /\b(?:mcc1-|mc1\.|mct1\.|mct-link\.)[A-Za-z0-9_-]{22,}\b/u;

function object(value: unknown): Record<string, unknown> | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function own(value: Record<string, unknown>, key: string) {
    return Object.hasOwn(value, key) ? value[key] : undefined;
}

export function normalizeProfileSetsName(value: unknown) {
    if (typeof value !== "string" || value.length > maxProfileSetsNameLength) return;
    const label = value.normalize("NFC").trim();
    if (label.length <= maxProfileSetsNameLength && !urlLike.test(label) && !deviceCode.test(label)) return safeProfileName(label) ?? undefined;
}

export function profileSetsNameKey(name: string) {
    return name.toLowerCase().normalize("NFC");
}

function sextet(code: number) {
    if (code >= 65 && code <= 90) return code - 65;
    if (code >= 97 && code <= 122) return code - 71;
    if (code >= 48 && code <= 57) return code + 4;
    if (code === 43) return 62;
    if (code === 47) return 63;
    return -1;
}

function readEncodedByte(text: string, start: number, index: number) {
    const group = start + Math.floor(index / 3) * 4;
    const part = index % 3;
    const high = sextet(text.charCodeAt(group + part));
    const low = sextet(text.charCodeAt(group + part + 1));
    return ((high << (2 + part * 2)) | (low >> (4 - part * 2))) & 0xff;
}

function inspectEnvelope(text: string) {
    const type = prefixes.find(({ prefix }) => text.startsWith(prefix));
    if (!type) return;
    const start = type.prefix.length;
    const encoded = text.length - start;
    if (encoded < 4 || encoded > maxEncodedBytes || encoded % 4 !== 0) return;
    const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
    const dataEnd = text.length - padding;
    const bytes = encoded / 4 * 3 - padding;
    if (bytes > maxProfileSetsImageBytes) return;
    for (let index = start; index < dataEnd; index++) {
        if (sextet(text.charCodeAt(index)) < 0) return;
    }
    const padMask = padding === 2 ? 15 : padding === 1 ? 3 : 0;
    if ((sextet(text.charCodeAt(dataEnd - 1)) & padMask) !== 0) return;
    const byte = (index: number) => readEncodedByte(text, start, index);
    const matches = (offset: number, signature: number[]) =>
        offset >= 0 && offset + signature.length <= bytes && signature.every((value, index) => byte(offset + index) === value);
    if (type.mime === "image/png") {
        if (bytes < 45 || !matches(0, pngHeader) || !matches(bytes - pngEnd.length, pngEnd)) return;
    } else if (type.mime === "image/jpeg") {
        if (bytes < 12 || !matches(0, jpegHeader) || !matches(bytes - jpegEnd.length, jpegEnd)) return;
    } else if (bytes < 15 || !matches(0, gifHeader) || (byte(4) !== 0x37 && byte(4) !== 0x39)
        || byte(5) !== 0x61 || byte(bytes - 1) !== 0x3b) return;
    return type;
}

function containsPngImage(bytes: Uint8Array) {
    // inspectBytes has already verified the chunk boundaries.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let hasImage = false;
    for (let offset = 33; offset + 12 <= bytes.length;) {
        const length = view.getUint32(offset);
        const type = view.getUint32(offset + 4);
        if (type === 0x49444154 && length) hasImage = true;
        if (type === 0x49454e44) return hasImage && length === 0 && offset + 12 === bytes.length;
        offset += length + 12;
    }
    return false;
}

function containsJpegScan(bytes: Uint8Array) {
    // Look for scan data after the verified frame, before the final EOI marker.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let offset = 2; offset + 4 <= bytes.length;) {
        if (bytes[offset++] !== 0xff) return false;
        while (bytes[offset] === 0xff) offset++;
        const marker = bytes[offset++];
        if (marker === 0xd9) return false;
        if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (offset + 2 > bytes.length) return false;
        const length = view.getUint16(offset);
        if (length < 2 || offset + length > bytes.length) return false;
        if (marker === 0xda) return length >= 6 && offset + length < bytes.length - 2;
        offset += length;
    }
    return false;
}

function gifImage(bytes: Uint8Array) {
    const number = (offset: number) => bytes[offset] | (bytes[offset + 1] << 8);
    const tableBytes = (flags: number) => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
    const width = number(6);
    const height = number(8);
    checkDimensions(width, height);
    if (width > MAX_OUTPUT_EDGE || height > MAX_OUTPUT_EDGE) return false;
    let offset = 13 + tableBytes(bytes[10]);
    let images = 0;
    function skipSubBlocks() {
        while (offset < bytes.length) {
            const size = bytes[offset++];
            if (!size) return true;
            offset += size;
        }
        return false;
    }
    while (offset < bytes.length) {
        const tag = bytes[offset++];
        if (tag === 0x3b) return images > 0 && offset === bytes.length;
        if (tag === 0x21) {
            if (![0xf9, 0xff, 0xfe, 0x01].includes(bytes[offset++]) || !skipSubBlocks()) return false;
            continue;
        }
        if (tag !== 0x2c || offset + 9 > bytes.length) return false;
        const frameWidth = number(offset + 4);
        const frameHeight = number(offset + 6);
        if (!frameWidth || !frameHeight || number(offset) + frameWidth > width || number(offset + 2) + frameHeight > height) return false;
        offset += 9 + tableBytes(bytes[offset + 8]);
        const lzwSize = bytes[offset++];
        if (lzwSize === undefined || lzwSize < 2 || lzwSize > 8 || !bytes[offset] || !skipSubBlocks()) return false;
        images++;
    }
    return false;
}

export function validateProfileSetsImage(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const type = inspectEnvelope(value);
    if (!type) return false;
    let bytes: Uint8Array | undefined;
    try {
        bytes = base64.decode(value.slice(type.prefix.length));
        if (type.mime === "image/gif") return gifImage(bytes);
        const dimensions = inspectBytes(bytes);
        return dimensions.mime === type.mime && dimensions.width <= MAX_OUTPUT_EDGE && dimensions.height <= MAX_OUTPUT_EDGE
            && (type.mime === "image/png" ? containsPngImage(bytes) : containsJpegScan(bytes));
    } catch { return false; }
    finally { bytes?.fill(0); }
}

export function encodeProfileSetsImage(bytes: Uint8Array, format: "png" | "gif") {
    if (bytes.length > maxProfileSetsImageBytes || !bytes.length) return;
    const value = "data:image/" + format + ";base64," + base64.encode(bytes);
    if (validateProfileSetsImage(value)) return value;
}

// Stored records have already passed the full check. Recheck their shape, canonical
// base64 and signatures without decoding each image while browsing the list.
export function isStoredProfileSetsImagePreset(value: unknown): value is ProfileSetsImagePreset {
    const row = object(value);
    const name = normalizeProfileSetsName(row?.name);
    if (!row || !name || Object.keys(row).some(key => key !== "name" && key !== "avatar" && key !== "banner")
        || !Object.hasOwn(row, "name") || name !== row.name) return false;
    let hasImage = false;
    for (const field of ["avatar", "banner"]) {
        if (!Object.hasOwn(row, field)) continue;
        const image = row[field];
        if (typeof image !== "string" || !inspectEnvelope(image)) return false;
        hasImage = true;
    }
    return hasImage;
}

export function validateProfileSets(value: unknown): ProfileSetsImagePreset[] | undefined {
    if (!Array.isArray(value) || value.length > maxProfileSetsPresets) return;
    const names = new Set<string>();
    for (const row of value) {
        if (!isStoredProfileSetsImagePreset(row)) return;
        const key = profileSetsNameKey(row.name);
        if (names.has(key)) return;
        names.add(key);
    }
    return value;
}

function importedImage(value: unknown, allowDefault: boolean) {
    if (value == null || (allowDefault && typeof value === "string" && defaultAvatar.test(value))) return undefined;
    return validateProfileSetsImage(value) ? value : null;
}

export function readClassicProfileSets(data: Uint8Array) {
    if (!(data instanceof Uint8Array) || !data.length || data.length > maxProfileSetsFileBytes) return;
    let parsed: unknown;
    try { parsed = JSON.parse(decodeSunbirdCloudText(data)); } catch { return; }
    if (!Array.isArray(parsed) || parsed.length > maxProfileSetsPresets) return;

    const records: { images: ProfileSetsImagePreset; row: Record<string, unknown>; }[] = [];
    const names = new Set<string>();
    for (const value of parsed) {
        const row = object(value);
        if (!row) return;
        const name = normalizeProfileSetsName(own(row, "name"));
        if (!name) return;
        const key = profileSetsNameKey(name);
        if (names.has(key)) return;
        names.add(key);
        const avatar = importedImage(own(row, "avatarDataUrl"), true);
        const banner = importedImage(own(row, "bannerDataUrl"), false);
        if (avatar === null || banner === null) return;
        records.push({ images: { name, ...(avatar && { avatar }), ...(banner && { banner }) }, row });
    }
    return records;
}

export function parseProfileSetsImport(data: Uint8Array): ProfileSetsImagePreset[] | undefined {
    return readClassicProfileSets(data)?.flatMap(({ images }) => images.avatar || images.banner ? [images] : []);
}

export function profileSetsClassicExport(value: unknown) {
    const presets = validateProfileSets(value);
    if (!presets) return;
    const records = [];
    for (const { name, avatar, banner } of presets) {
        if ((avatar && !validateProfileSetsImage(avatar)) || (banner && !validateProfileSetsImage(banner))) return;
        records.push({ name, ...(avatar && { avatarDataUrl: avatar }), ...(banner && { bannerDataUrl: banner }) });
    }
    return encodeSunbirdText(JSON.stringify(records) + "\n", maxProfileSetsFileBytes);
}
