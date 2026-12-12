/* SPDX-License-Identifier: GPL-3.0-or-later */

import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import {
    encodeProfileSetsImage, maxProfileSetsFileBytes, maxProfileSetsImageBytes, normalizeProfileSetsName,
    type ProfileSetsImagePreset
} from "./profile-sets-import.mts";
import { validateStoredProfile } from "./save-profile-fields.mts";

const fileLimits = {
    "profil.json": 16 * 1024,
    "avatar.png": maxProfileSetsImageBytes, "avatar.gif": maxProfileSetsImageBytes,
    "banniere.png": maxProfileSetsImageBytes, "banniere.gif": maxProfileSetsImageBytes
};
const months = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

function checksum(bytes: Uint8Array) {
    let crc = -1;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    return (~crc) >>> 0;
}

function archiveEntries(data: Uint8Array) {
    if (data.length < 22 || data.length > maxProfileSetsFileBytes) return;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const u16 = (at: number) => view.getUint16(at, true);
    const u32 = (at: number) => view.getUint32(at, true);
    const end = data.length - 22;
    if (u32(end) !== 0x06054b50 || u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 20) !== 0) return;
    const count = u16(end + 10);
    const central = u32(end + 16);
    if (count < 2 || count > 3 || u16(end + 8) !== count || central + u32(end + 12) !== end) return;
    let directory = central;
    let local = 0;
    const entries = new Map<string, Uint8Array>();
    for (let index = 0; index < count; index++) {
        if (directory + 46 > end || local + 30 > central
            || u32(directory) !== 0x02014b50 || u32(local) !== 0x04034b50) return;
        const flags = u16(directory + 8);
        const crc = u32(directory + 16);
        const size = u32(directory + 20);
        const length = u16(directory + 28);
        const firstName = directory + 46;
        const firstByte = local + 30 + length;
        const descriptor = firstByte + size;
        const nextLocal = descriptor + 16;
        // SaveProfile streams STORE entries with a signed data descriptor and
        // no extra fields. Never inflate, interpret paths, or accept overlaps.
        if ((flags & ~0x800) !== 8 || u16(directory + 10) !== 0 || u32(directory + 24) !== size || !size
            || length < 10 || length > 12 || firstName + length > end || nextLocal > central
            || u16(directory + 30) !== 0 || u16(directory + 32) !== 0 || u16(directory + 34) !== 0
            || u32(directory + 42) !== local || u16(local + 6) !== flags || u16(local + 8) !== 0
            || u16(local + 26) !== length || u16(local + 28) !== 0) return;
        const name = String.fromCharCode(...data.subarray(firstName, firstName + length));
        if (!Object.hasOwn(fileLimits, name) || size > fileLimits[name as keyof typeof fileLimits] || entries.has(name)
            || name !== String.fromCharCode(...data.subarray(local + 30, firstByte))
            || u32(descriptor) !== 0x08074b50 || u32(descriptor + 4) !== crc
            || u32(descriptor + 8) !== size || u32(descriptor + 12) !== size) return;
        const bytes = data.subarray(firstByte, descriptor);
        if (checksum(bytes) !== crc) return;
        entries.set(name, bytes);
        directory = firstName + length;
        local = nextLocal;
    }
    if (directory === end && local === central) return entries;
}

function snapshotName(value: unknown) {
    if (typeof value !== "string" || value.length !== 24) return;
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) return;
    const month = months[date.getUTCMonth()];
    const clock = value.slice(11, 19).replace(":", "h").replace(":", "m");
    const label = "Images du " + date.getUTCDate() + " " + month + " " + date.getUTCFullYear() + " à " + clock + "s UTC";
    return normalizeProfileSetsName(label);
}

export function parseProfileSetsArchive(file: Uint8Array, account: string): ProfileSetsImagePreset | undefined {
    if (!(file instanceof Uint8Array)) return;
    const entries = archiveEntries(file);
    const metadata = entries?.get("profil.json");
    if (!entries || !metadata) return;
    let raw: unknown;
    try { raw = JSON.parse(decodeSunbirdCloudText(metadata)); } catch { return; }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const record = raw as Record<string, unknown>;
    if (record.version !== 1 || record.source !== "sunbird-current-user-cache" || record.accountId !== account
        || Object.keys(record).length !== 5) return;
    const name = snapshotName(record.exportedAt);
    const profile = validateStoredProfile(record.profile);
    if (!name || !profile) return;
    const preset: ProfileSetsImagePreset = { name };
    for (const [field, filename, hash] of [
        ["avatar", "avatar", profile.avatarHash], ["banner", "banniere", profile.bannerHash]
    ] as const) {
        const png = entries.get(filename + ".png");
        const gif = entries.get(filename + ".gif");
        if (!png && !gif) continue;
        if (!hash || (hash.startsWith("a_") ? !gif || png : !png || gif)) return;
        const image = png ? encodeProfileSetsImage(png, "png") : gif && encodeProfileSetsImage(gif, "gif");
        if (!image) return;
        preset[field] = image;
    }
    if (preset.avatar || preset.banner) return preset;
}
