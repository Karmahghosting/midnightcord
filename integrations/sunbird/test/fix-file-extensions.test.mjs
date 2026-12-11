/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { prepareFileExtensionCorrection, registerFixFileExtensions } from "../fix-file-extensions.mts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==", "base64");
const svg = Buffer.from('\uFEFF<?xml version="1.0"?>\n<svg role="img" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');

function iso(brand) {
    const data = Buffer.alloc(20);
    data.writeUInt32BE(data.length);
    data.write("ftyp", 4);
    data.write(brand, 8);
    data.write("isom", 16);
    return data;
}

function ogg() {
    const data = Buffer.alloc(35);
    data.write("OggS");
    data[5] = 2;
    data[26] = 1;
    data[27] = 7;
    data.write("\x01vorbis", 28);
    return data;
}

test("keeps the Classic aliases only when the detected file type matches the new extension", () => {
    for (const [filename, data, expected] of [
        ["Photo de famille (1).JPE", jpeg, "Photo de famille (1).jpg"],
        ["SPOILER_icone.cur", png, "SPOILER_icone.png"],
        ["dessin.ai", svg, "dessin.svg"],
        ["export.oga", ogg(), "export.ogg"],
        ["film.m4v", iso("isom"), "film.mp4"],
        ["chapitre.m4b", iso("M4B "), "chapitre.m4a"],
        ["clip.qt", iso("qt  "), "clip.mov"]
    ]) assert.deepEqual(prepareFileExtensionCorrection(filename, data), { kind: "corrected", filename: expected });
});

test("rejects actual incompatible formats, ambiguous brands, and incomplete signatures", () => {
    for (const [name, data] of [
        ["film.avi", Buffer.from("RIFF0000AVI LIST")], ["clip.m4v", iso("avif")], ["clip.m4v", iso("qt  ")],
        ["clip.qt", iso("mp42")], ["photo.bmp", Buffer.from("BM123456789012345")], ["photo.jpe", png],
        ["son.aac", Buffer.from([255, 241, 80, 128, 12])], ["son.oga", ogg().subarray(0, 29)],
        ["dessin.svgz", Buffer.from([0x1f, 0x8b, 8, 0])], ["dessin.eps", Buffer.from('%!PS-Adobe-3.0 EPSF-3.0')],
        ["dessin.ai", Buffer.from('<svg title="xmlns=\'http://www.w3.org/2000/svg\'" />')],
        ["logo.cur", png.subarray(0, 18)]
    ]) assert.deepEqual(prepareFileExtensionCorrection(name, data), { kind: "unverified" });
    assert.deepEqual(prepareFileExtensionCorrection("archive.tar.qt", iso("qt  ")), { kind: "unchanged" });
    assert.deepEqual(prepareFileExtensionCorrection("photo.jpg", jpeg), { kind: "unchanged" });
    assert.deepEqual(prepareFileExtensionCorrection("sans-extension", jpeg), { kind: "unchanged" });
    for (const name of ["../escape.jpe", "C:\\Users\\a.jpe", "CON.jpe", "clip.jpe.", "LPT².pjp", "a\u202Eb.jpe"]) {
        assert.deepEqual(prepareFileExtensionCorrection(name, jpeg), { kind: "unsafe-name" });
    }
});

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const channelId = "323456789012345678";

function fixture(save = async () => "saved", enabled = true) {
    const place = { currentUserId: account, channelId };
    const replies = [];
    const dialogs = [];
    let command, schema, switchAccount, unload;
    const settings = { fixFileExtensionsEnabled: false };
    const module = registerFixFileExtensions({
        platform: "windows",
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; },
        settings: {
            define(next) {
                schema = next.fixFileExtensionsEnabled;
                settings.fixFileExtensionsEnabled = schema.default;
                return settings;
            }
        },
        commands: { register(next) { command = next; } },
        ui: {
            currentPlace: () => ({ ...place }),
            offerFileDownload(file) { dialogs.push(file); return save(file); }
        }
    }, { enabled });
    return {
        module, command, place, replies, dialogs, switchAccount, unload,
        enable(value) { settings.fixFileExtensionsEnabled = value; schema.onChange(value); },
        execute(fichier, currentUserId = null, originChannelId = channelId) {
            return command.execute("", { currentUserId, channelId: originChannelId, options: { fichier }, reply: text => replies.push(text) });
        }
    };
}

test("requires native Windows save and the account lifecycle", () => {
    const unavailable = () => assert.fail("A missing capability must not register the tool");
    const host = {
        platform: "windows", settings: { define: unavailable }, commands: { register: unavailable },
        ui: { currentPlace: unavailable, offerFileDownload: unavailable }, onUnload: unavailable, onAccountSwitch: unavailable
    };
    assert.equal(registerFixFileExtensions({ ...host, platform: "linux" }), undefined);
    assert.equal(registerFixFileExtensions({ ...host, ui: { currentPlace: unavailable } }), undefined);
    assert.equal(registerFixFileExtensions({ ...host, onUnload: undefined }), undefined);
});

test("offers only the explicitly selected verified file and leaves its bytes untouched", async () => {
    const f = fixture(undefined, false);
    const file = { filename: "photo.jpe", data: jpeg };
    assert.equal(f.command.name, "midnightcord-corriger-extension");
    assert.equal(f.command.options[0].type, "attachment");
    await f.execute(file);
    assert.match(f.replies.at(-1), /Active la correction/u);
    f.enable(true);
    await f.execute(file, otherAccount);
    await f.execute(file, account, "423456789012345678");
    assert.deepEqual(f.dialogs, []);
    await f.execute({ filename: file.filename, data: png });
    assert.match(f.replies.at(-1), /ne correspond pas/u);
    await f.execute({ filename: file.filename, data: new Uint8Array(8 * 1024 * 1024 + 1) });
    assert.match(f.replies.at(-1), /8 Mio/u);
    assert.deepEqual(f.dialogs, []);
    await f.execute(file);
    assert.equal(f.dialogs.length, 1);
    assert.equal(f.dialogs[0].filename, "photo.jpg");
    assert.equal(f.dialogs[0].data, jpeg);
    assert.match(f.replies.at(-1), /copie a été enregistrée/u);
});

test("avoids a second native dialog, ignores stale replies and leaves an existing destination alone", async () => {
    const file = { filename: "archive.jpe", data: jpeg };
    for (const cause of ["account switch", "disabled", "unloaded", "cancelled"]) {
        const deferred = Promise.withResolvers();
        const f = fixture(() => deferred.promise);
        const first = f.execute(file);
        await f.execute(file);
        if (cause === "account switch") { f.place.currentUserId = otherAccount; f.switchAccount(otherAccount); }
        if (cause === "disabled") f.enable(false);
        if (cause === "unloaded") f.unload();
        deferred.resolve(cause === "cancelled" ? "cancelled" : "saved");
        await first;
        assert.equal(f.dialogs.length, 1);
        assert.deepEqual(f.replies, ["Une copie est déjà en cours."]);
    }
    const exists = fixture(async () => "exists");
    await exists.execute(file);
    assert.equal(exists.dialogs.length, 1);
    assert.match(exists.replies[0], /porte déjà ce nom/u);
});
