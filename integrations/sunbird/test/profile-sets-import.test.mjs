/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
    isStoredProfileSetsImagePreset, maxProfileSetsFileBytes, maxProfileSetsImageBytes, maxProfileSetsPresets,
    parseProfileSetsImport, validateProfileSets, validateProfileSetsImage
} from "../profile-sets-import.mts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==", "base64");
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

function uri(type, bytes) { return "data:image/" + type + ";base64," + bytes.toString("base64"); }
function file(value) { return Buffer.from(JSON.stringify(value)); }

const portrait = uri("png", png);
const banner = uri("jpeg", jpeg);
const animated = uri("gif", gif);
const defaultDiscordAvatar = "https://cdn.discordapp.com/embed/avatars/3.png";

test("projects the Classic array into named JPEG, PNG and GIF images without carrying non-image fields", () => {
    const input = file([
        { name: "  E\u0301té  ", avatarDataUrl: portrait, bannerDataUrl: banner,
            avatarRaw: "unused", bio: "Private biography", token: "secret", accountId: "123", url: "https://example.test/" },
        { name: "Animation", avatarDataUrl: null, bannerDataUrl: animated, avatar: "unused" },
        { name: "Par défaut", avatarDataUrl: defaultDiscordAvatar + "?size=256", bannerDataUrl: null },
        { name: "Bannière seule", avatarDataUrl: defaultDiscordAvatar, bannerDataUrl: banner }
    ]);
    const previous = Buffer.from(input);
    assert.deepEqual(parseProfileSetsImport(input), [
        { name: "Été", avatar: portrait, banner },
        { name: "Animation", banner: animated },
        { name: "Bannière seule", banner }
    ]);
    assert.deepEqual(input, previous, "the caller owns and may wipe the incoming bytes");
    assert.deepEqual(parseProfileSetsImport(file([])), []);
    assert.deepEqual(parseProfileSetsImport(file([{ name: "Vide", avatarDataUrl: null }])), []);
    const classicGif = Buffer.concat([Buffer.from("GIF87a"), gif.subarray(6, 19), gif.subarray(27)]);
    assert.equal(validateProfileSetsImage(uri("gif", classicGif)), true);
});

test("rejects malformed or mislabeled image data and remote URLs as an atomic import", () => {
    const unsupported = [
        portrait.replace("image/png", "image/jpeg"),
        portrait.replace("image/png", "image/webp"),
        portrait.replace("image/png", "IMAGE/PNG"),
        portrait.replace(";base64,", ";name=portrait.png;base64,"),
        portrait.replace("base64,", "base64, "),
        portrait.replace(/\//g, "_"),
        portrait.slice(0, -1),
        portrait.replace(/I=$/, "J="),
        uri("png", Buffer.concat([png, Buffer.from("other data"), png.subarray(-12)])),
        uri("png", Buffer.concat([png.subarray(0, 33), png.subarray(-12)])),
        uri("jpeg", jpeg.subarray(0, -3)),
        uri("gif", gif.subarray(0, -1)),
        uri("gif", Buffer.from("GIF89a\x01\0\x01\0\0\0\0\0\x3b", "binary")),
        "https://example.test/portrait.png",
        "https://cdn.discordapp.com/embed/avatars/3.png?token=redacted",
        "https://cdn.discordapp.com/avatars/123/portrait.png",
        { imageUri: portrait }, true, 42
    ];
    for (const asset of unsupported) {
        assert.equal(parseProfileSetsImport(file([{ name: "Valide", avatarDataUrl: portrait },
            { name: "Invalide", avatarDataUrl: asset }])), undefined);
    }
    assert.equal(parseProfileSetsImport(file([{ name: "Bannière distante", bannerDataUrl: defaultDiscordAvatar }])), undefined);
    assert.equal(Buffer.from(portrait.slice(portrait.indexOf(",") + 1).replace(/I=$/, "J="), "base64").equals(png), true);
});

test("uses strict UTF-8, safe normalized names and case-insensitive uniqueness", () => {
    const invalidNames = ["", " ", "Nom\nsuite", "A\u202EB", "\ud800", "A".repeat(65),
        "https://example.test", "lien www.example.test", "mcc1-" + "A".repeat(43), "projet@example.test", 3];
    for (const name of invalidNames) {
        assert.equal(parseProfileSetsImport(file([{ name, avatarDataUrl: portrait }])), undefined);
    }
    assert.equal(parseProfileSetsImport(file([{ name: " E\u0301tÉ ", avatarDataUrl: portrait },
        { name: "été", bannerDataUrl: banner }])), undefined);
    assert.equal(parseProfileSetsImport(file({ presets: [] })), undefined);
    assert.equal(parseProfileSetsImport(file([null])), undefined);
    assert.equal(parseProfileSetsImport(Buffer.from([0x5b, 0x22, 0xc3, 0x22, 0x5d])), undefined);
    assert.equal(parseProfileSetsImport(Buffer.alloc(maxProfileSetsFileBytes + 1)), undefined);
    assert.equal(parseProfileSetsImport(file(Array.from({ length: maxProfileSetsPresets + 1 }, (_value, index) => ({ name: "Nom " + index })))), undefined);

    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "TextDecoder");
    try {
        Object.defineProperty(globalThis, "TextDecoder", { configurable: true, value: undefined });
        assert.deepEqual(parseProfileSetsImport(file([{ name: "Élodie", avatarDataUrl: portrait }])),
            [{ name: "Élodie", avatar: portrait }]);
        assert.equal(parseProfileSetsImport(Buffer.from([0x5b, 0x22, 0xc3, 0x22, 0x5d])), undefined);
    } finally { Object.defineProperty(globalThis, "TextDecoder", descriptor); }
});

function jpegOfSize(size) {
    const sections = [jpeg.subarray(0, 2)];
    for (let remaining = size - jpeg.length; remaining > 0;) {
        const length = Math.min(remaining, 32_000);
        if (length < 4) throw new RangeError("test JPEG comment is too short");
        const comment = Buffer.alloc(length, 0x41);
        comment.writeUInt16BE(0xfffe);
        comment.writeUInt16BE(length - 2, 2);
        sections.push(comment);
        remaining -= length;
    }
    return Buffer.concat([...sections, jpeg.subarray(2)]);
}

test("matches the scoped profile-write bound at exactly 190 KiB decoded", () => {
    const limited = uri("jpeg", jpegOfSize(maxProfileSetsImageBytes));
    assert.equal(validateProfileSetsImage(limited), true);
    assert.equal(validateProfileSetsImage(uri("jpeg", jpegOfSize(maxProfileSetsImageBytes + 1))), false);
    assert.deepEqual(parseProfileSetsImport(file([{ name: "Grand format", bannerDataUrl: limited }])),
        [{ name: "Grand format", banner: limited }]);
    const excessive = Buffer.from(png);
    excessive.writeUInt32BE(5000, 16);
    assert.equal(validateProfileSetsImage(uri("png", excessive)), false);
});

test("validates normalized local records without accepting extra fields, invalid names or duplicate record names", () => {
    const rows = [{ name: "Été", avatar: portrait }, { name: "Animation", banner: animated }];
    assert.deepEqual(validateProfileSets(rows), rows);
    assert.deepEqual(validateProfileSets([]), []);
    assert.equal(validateProfileSets([{ name: "Été", avatar: portrait }, { name: "été", banner }]), undefined);
    assert.equal(validateProfileSets(Array.from({ length: 9 }, (_value, index) => ({ name: "Nom " + index, avatar: portrait }))), undefined);
    for (const row of [
        { name: "Sans asset" }, { name: undefined, avatar: portrait }, { name: " E\u0301té ", avatar: portrait },
        { name: "Signature", avatar: portrait.replace("image/png", "image/gif") }, { name: "Null", avatar: null },
        { name: "Bonus", avatar: portrait, bio: "Secret" }, { name: "Distance", avatar: defaultDiscordAvatar },
        { name: "Field", avatarDataUrl: portrait }
    ]) assert.equal(isStoredProfileSetsImagePreset(row), false);
});
