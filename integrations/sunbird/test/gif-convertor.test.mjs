/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

import gifenc from "gifenc";

import { createGifConvertorRuntime, startGifConvertorCompanion } from "../gif-convertor-companion.mjs";
import { gifConversionInput, inspectConvertedGif, maxGifConversionBytes } from "../gif-convertor-policy.mts";
import { registerGifConvertor } from "../gif-convertor.mts";

const source = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=", "base64");
const userId = "123456789012345678";
const otherId = "223456789012345678";
const gif = gifenc.GIFEncoder();
gif.writeFrame(Uint8Array.from([0]), 1, 1, { palette: [[255, 0, 0], [0, 0, 0]] });
gif.finish();
const encoded = Buffer.from(gif.bytes());

async function fixture(t, {
    choose, download, tamper, native, commands = true, folder = true, enabled = true,
    original = source, converted = encoded, contentType = "image/png"
} = {}) {
    const directory = folder ? await mkdtemp(join(tmpdir(), "midnightcord-gif-test-")) : undefined;
    const companion = await startGifConvertorCompanion({ async convert(input, mime) {
        assert.deepEqual(input, original);
        assert.equal(mime, contentType);
        return converted;
    } }, directory, { port: 0 });
    t.after(async () => {
        await companion.close();
        if (directory) {
            for (const name of await readdir(directory)) await unlink(join(directory, name));
            await rmdir(directory);
        }
    });
    const requests = [];
    const replies = [];
    const sheets = [];
    let command, switchAccount, unload, schema;
    const host = {
        settings: { define(settings) {
            schema = settings;
            enabled = schema.gifConvertorEnabled.default;
            return { get gifConvertorEnabled() { return enabled; } };
        } },
        commands: commands ? { register(spec) { command = spec; } } : undefined,
        ui: {
            ...native?.ui,
            offerFileDownload: download,
            async showSheet(sheet) { sheets.push(sheet); return choose?.(sheet, switchAccount) ?? 0; }
        },
        fetchBytes: native?.fetchBytes,
        sleep: () => setTimeout(1),
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(cleanup) { unload = cleanup; },
        async fetch(url, init) {
            assert.match(url, /^http:\/\/127\.0\.0\.1:43922\/v1\/gif(?:\/|$)/);
            requests.push({ path: new URL(url).pathname, method: init.method });
            const response = await fetch(url.replace(":43922/", `:${companion.port}/`), init);
            const text = await response.text();
            return { status: response.status, ok: response.ok, text: () => tamper?.(url, text) ?? text };
        }
    };
    const module = registerGifConvertor(host, { enabled });

    async function run(options = {}) {
        const returned = await command.execute("", {
            currentUserId: userId,
            options: { fichier: { filename: "image.png", data: source }, code: companion.code, ...options },
            reply(value) { replies.push(value); return "local"; }
        });
        assert.equal(returned, undefined, "a returned command result could be sent to a Discord channel");
    }
    return {
        directory, companion, run, requests, replies, sheets, schema, module, command,
        switchAccount, unload, disable() { enabled = false; schema.gifConvertorEnabled.onChange(false); }
    };
}

test("previews a verified GIF and saves only the explicitly chosen native file", async t => {
    const downloads = [];
    const f = await fixture(t, { folder: false, async download(file) { downloads.push(file); return "saved"; } });
    await f.run();
    assert.deepEqual(f.sheets[0].options, ["Choisir la destination", "Annuler"]);
    assert.equal(downloads[0].filename, "image-converti.gif");
    assert.deepEqual(Buffer.from(downloads[0].data), encoded);
    assert.equal(f.replies.at(-1), "GIF enregistré.");
    assert.deepEqual(f.requests.map(({ method }) => method), ["POST", "GET", "GET", "DELETE"]);
    assert.doesNotMatch(JSON.stringify(f.sheets), /mcg1\./);
});

test("stock save writes only after confirmation and preserves an existing destination file", async t => {
    const f = await fixture(t);
    await writeFile(join(f.directory, "image-converti.gif"), "previous", { flag: "wx" });
    await f.run();
    assert.deepEqual(f.sheets[0].options, ["Enregistrer dans le dossier du compagnon", "Annuler"]);
    assert.equal(await readFile(join(f.directory, "image-converti.gif"), "utf8"), "previous");
    assert.deepEqual(await readFile(join(f.directory, "image-converti-2.gif")), encoded);
    assert.match(f.replies.at(-1), /image-converti-2\.gif/);
    assert.deepEqual(f.requests.map(({ method }) => method), ["POST", "GET", "PUT", "DELETE"]);
});

test("cancelled, stale or malformed output never dispatches a save", async t => {
    for (const mode of ["cancel", "account", "bytes"]) await t.test(mode, async sub => {
        let downloads = 0;
        const f = await fixture(sub, {
            choose(sheet, switchAccount) {
                if (mode === "account") switchAccount(otherId);
                return mode === "cancel" ? sheet.options.indexOf("Annuler") : 0;
            },
            async download() { downloads++; return "saved"; },
            tamper(url, result) {
                if (mode === "bytes" && url.endsWith("/data")) {
                    const invalid = Buffer.from(encoded);
                    invalid[0] = 0;
                    return JSON.stringify({ data: invalid.toString("base64url") });
                }
                return result;
            }
        });
        await f.run();
        assert.deepEqual(await readdir(f.directory), []);
        assert.equal(downloads, 0);
        assert.ok(f.requests.every(({ method }) => method !== "PUT"));
        if (mode === "bytes") assert.match(f.replies.at(-1), /résultat GIF invalide/);
    });
});

test("disabled or invalid commands never transmit and loopback refuses unauthorized origins", async t => {
    const disabled = await fixture(t, { enabled: false });
    await disabled.run();
    assert.deepEqual(disabled.requests, []);
    const f = await fixture(t);
    await f.run({ code: "fixture-invalid\n" });
    await f.run({ fichier: { filename: "fake.mp4", data: new Uint8Array(20) } });
    assert.deepEqual(f.requests, []);
    const local = `http://127.0.0.1:${f.companion.port}/v1/gif`;
    assert.equal((await fetch(local, { method: "POST" })).status, 401);
    assert.equal((await fetch(local, { method: "POST", headers: {
        Origin: "https://example.test", Authorization: `Bearer ${f.companion.code}`
    } })).status, 403);
});

const channelId = "323456789012345678";
const messageId = "423456789012345678";
const attachmentId = "523456789012345678";

function attachment(filename, overrides = {}) {
    return {
        id: attachmentId, filename, size: source.length,
        url: `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/${filename}`,
        ...overrides
    };
}

function message(attachments, flags = 0) {
    return { currentUserId: userId, channelId, messageId, message: { id: messageId, channel_id: channelId, attachments, flags } };
}

async function nativeFixture(t, { picker, namedPicker, select, fetchBytes, ...options } = {}) {
    const place = { currentUserId: userId, channelId };
    const pages = [];
    const notices = [];
    let action, removed;
    const f = await fixture(t, { ...options, native: {
        fetchBytes,
        ui: {
            supportsRevocablePageInput: true,
            currentPlace: () => ({ ...place }),
            chooseLocalFile: picker,
            chooseLocalFiles: namedPicker,
            choose: select,
            toast: value => notices.push(value),
            openRevocablePage(page) {
                pages.push(page);
                return { revoke() { page.revoked = true; } };
            },
            addMessageAction(spec) {
                action = spec;
                return () => { removed = true; };
            }
        }
    } });
    return {
        ...f, place, pages, notices, action,
        get removed() { return removed; },
        input() { return pages.at(-1).sections.find(section => section.type === "input"); },
        press(label) {
            const button = pages.at(-1).sections.find(section => section.type === "buttons").buttons.find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        async complete() {
            for (let attempt = 0; attempt < 400 && !pages.at(-1)?.revoked; attempt++) await setTimeout(5);
            assert.equal(pages.at(-1)?.revoked, true);
        }
    };
}

test("native GifConvertor uses its settings and Backpack button without command support", async t => {
    const bytes = Uint8Array.from(source);
    const downloads = [];
    const f = await nativeFixture(t, {
        folder: false, commands: false,
        async picker(options) {
            assert.deepEqual(options, { maxBytes: maxGifConversionBytes });
            return bytes;
        },
        async download(file) { downloads.push({ ...file, data: file.data.slice() }); return "saved"; }
    });
    assert.equal(f.command, undefined);
    assert.equal(f.module.buttons[0].onPress, f.schema.gifConvertorOpen.onPress);
    f.module.buttons[0].onPress();
    const stale = f.input();
    f.press("Choisir le fichier…");
    assert.deepEqual(f.requests, []);
    f.input().onSubmit(f.companion.code);
    assert.equal(f.pages[0].revoked, true);
    stale.onSubmit("mcg1." + "a".repeat(43));
    f.press("Choisir le fichier…");
    await f.complete();
    assert.deepEqual(downloads, [{ filename: "fichier-converti.gif", data: Uint8Array.from(encoded) }]);
    assert.equal(f.notices.at(-1), "GIF enregistré.");
    assert.deepEqual(f.requests.map(({ method }) => method), ["POST", "GET", "GET", "DELETE"]);
    assert.ok(bytes.every(byte => byte === 0));
    assert.doesNotMatch(JSON.stringify(f.pages), /mcg1\./);
});

test("the named native picker preserves the selected basename and validates content independently of its suffix", async t => {
    const bytes = Uint8Array.from(source);
    const downloads = [];
    let picked = 0;
    const f = await nativeFixture(t, {
        folder: false, commands: false,
        picker() { assert.fail("the bytes-only fallback must not open when the named picker is available"); },
        async namedPicker(options) {
            picked++;
            assert.deepEqual(options, { maxBytes: maxGifConversionBytes, maxFiles: 1 });
            return [{ filename: "Nuit étoilée 🌙.bin", data: bytes }];
        },
        async download(file) { downloads.push({ ...file, data: file.data.slice() }); return "saved"; }
    });
    f.place.channelId = null;
    f.schema.gifConvertorOpen.onPress();
    f.input().onSubmit(f.companion.code);
    f.press("Choisir le fichier…");
    await f.complete();
    assert.equal(picked, 1);
    assert.deepEqual(downloads, [{ filename: "Nuit étoilée 🌙-converti.gif", data: Uint8Array.from(encoded) }]);
    assert.match(f.sheets[0].text, /^Nuit étoilée 🌙-converti\.gif\n/);
    assert.ok(bytes.every(value => !value));
});

test("named native picker cancellation, unsafe names, unexpected counts and invalid media never save", async t => {
    for (const mode of ["cancel", "path", "reserved", "bidi", "count", "content", "limit"]) await t.test(mode, async sub => {
        const bytes = mode === "limit" ? new Uint8Array(maxGifConversionBytes + 1).fill(1)
            : mode === "content" ? Uint8Array.of(1, 2, 3) : Uint8Array.from(source);
        const filename = mode === "path" ? "../fichier.png" : mode === "bidi" ? "fichier\u202e.png"
            : mode === "reserved" ? "CON.png" : "fichier.png";
        const second = Uint8Array.from(source);
        const f = await nativeFixture(sub, {
            picker() { assert.fail("a cancelled or invalid named selection must not open the fallback"); },
            namedPicker() {
                if (mode === "cancel") return null;
                return [{ filename, data: bytes }, ...(mode === "count" ? [{ filename: "autre.png", data: second }] : [])];
            },
            async download() { assert.fail("no invalid selection may open a save"); }
        });
        f.schema.gifConvertorOpen.onPress();
        f.input().onSubmit(f.companion.code);
        f.press("Choisir le fichier…");
        await f.complete();
        assert.deepEqual(f.requests, []);
        if (mode === "cancel") assert.deepEqual(f.notices, []);
        else assert.ok(bytes.every(value => !value));
        if (mode === "count") assert.ok(second.every(value => !value));
    });
});

test("a named picker retains the operation lock and erases a selection returned after an account switch", async t => {
    const deferred = Promise.withResolvers();
    const data = Uint8Array.from(source);
    const f = await nativeFixture(t, { namedPicker: () => deferred.promise });
    f.schema.gifConvertorOpen.onPress();
    f.input().onSubmit(f.companion.code);
    f.press("Choisir le fichier…");
    await f.run();
    assert.match(f.replies.at(-1), /déjà en cours/);
    f.place.currentUserId = otherId;
    f.switchAccount(otherId);
    f.schema.gifConvertorOpen.onPress();
    assert.match(f.notices.at(-1), /déjà en cours/);
    deferred.resolve([{ filename: "Capture.png", data }]);
    await f.complete();
    await setTimeout(0);
    assert.deepEqual(f.requests, []);
    assert.ok(data.every(value => !value));
});

test("native message conversion reads only the visible attachment selected from the current channel", async t => {
    const bytes = Uint8Array.from(source);
    const first = attachment("premiere.png");
    const secondId = "623456789012345678";
    const second = attachment("seconde.png", {
        id: secondId,
        url: `https://cdn.discordapp.com/attachments/${channelId}/${secondId}/seconde.png?ex=ab&is=cd&hm=${"a".repeat(64)}`
    });
    const accesses = [];
    const f = await nativeFixture(t, {
        select(options) {
            assert.deepEqual(options.options, ["premiere.png", "seconde.png"]);
            return 1;
        },
        async fetchBytes(url, options) { accesses.push({ url, options }); return { status: 200, body: bytes }; }
    });
    for (const bad of [
        message([attachment("SPOILER_image.png")]),
        message([attachment("surprise.gif")]),
        message([attachment("video.mp4", { ephemeral: true })]),
        message([attachment("image.png", { size: maxGifConversionBytes + 1 })]),
        message([{ ...first, url: first.url.replace("cdn.discordapp.com", "example.test") }]),
        message([{ ...first, url: first.url + "?width=300" }]),
        message([{ ...first, url: first.url.replace(channelId, otherId) }]),
        message([first], 1 << 6)
    ]) assert.equal(f.action.visible(bad), false);
    assert.equal(f.action.visible(message([attachment("video.mp4")])), true);
    assert.equal(f.action.visible(message([attachment("video.webm")])), true);
    const context = message([first, second]);
    assert.equal(f.action.visible(context), true);
    f.action.onPress(context);
    assert.deepEqual(accesses, []);
    f.input().onSubmit(f.companion.code);
    f.press("Préparer le GIF");
    await f.complete();
    assert.deepEqual(accesses, [{ url: second.url, options: { maxBytes: source.length } }]);
    assert.deepEqual(await readFile(join(f.directory, "seconde-converti.gif")), encoded);
    assert.ok(bytes.every(byte => byte === 0));
    f.unload();
    assert.equal(f.removed, true);
});

test("native GifConvertor preserves bytes through chunk boundaries and keeps an attachment’s Unicode name", async t => {
    const original = Buffer.alloc(maxGifConversionBytes, 0x37);
    original.write("ftyp", 4);
    const bytes = Uint8Array.from(original);
    const frame = new Uint8Array(256 * 256);
    let random = 239143;
    for (let i = 0; i < frame.length; i++) {
        random = Math.imul(random, 1664525) + 1013904223;
        frame[i] = random >>> 24;
    }
    const gif = gifenc.GIFEncoder();
    gif.writeFrame(frame, 256, 256, { palette: Array.from({ length: 256 }, (_, i) => [i, i, i]), delay: 80 });
    gif.finish();
    const output = gif.bytes();
    assert.ok(output.length > 48 * 1024);
    const filename = "vidéo-🌙.mp4";
    const selected = attachment(filename, {
        size: original.length, url: `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/${encodeURIComponent(filename)}`
    });
    const downloads = [];
    const f = await nativeFixture(t, {
        folder: false, original, converted: Buffer.from(output), contentType: "video/mp4",
        async fetchBytes() { return { status: 200, body: bytes }; },
        async download(file) { downloads.push({ ...file, data: file.data.slice() }); return "saved"; }
    });
    const context = message([selected]);
    assert.equal(f.action.visible(context), true);
    f.action.onPress(context);
    f.input().onSubmit(f.companion.code);
    f.press("Préparer le GIF");
    await f.complete();
    assert.deepEqual(downloads, [{ filename: "vidéo-🌙-converti.gif", data: output }]);
    assert.ok(bytes.every(byte => byte === 0));
});

test("native conversion revokes input and save after scope changes or malformed responses", async t => {
    for (const mode of ["channel", "account", "disable", "replaced", "size", "save"]) await t.test(mode, async sub => {
        let captured = Uint8Array.from(source);
        const selected = attachment("original.png");
        const context = message([selected]);
        let saves = 0;
        let reads = 0;
        const f = await nativeFixture(sub, {
            folder: false,
            async fetchBytes() {
                reads++;
                if (mode === "channel") f.place.channelId = otherId;
                if (mode === "account") { f.place.currentUserId = otherId; f.switchAccount(otherId); }
                if (mode === "disable") f.disable();
                if (mode === "replaced") context.message.attachments = [attachment("replacement.png")];
                if (mode === "size") captured = new Uint8Array(source.length - 1).fill(1);
                return { status: 200, body: captured };
            },
            choose() { if (mode === "save") f.place.channelId = otherId; return 0; },
            async download() { saves++; return "saved"; }
        });
        f.action.onPress(context);
        f.input().onSubmit(f.companion.code);
        f.press("Préparer le GIF");
        await f.complete();
        await setTimeout(0);
        assert.equal(reads, 1);
        assert.equal(saves, 0);
        assert.ok(captured.every(byte => byte === 0));
        if (mode === "save") assert.deepEqual(f.requests.map(({ method }) => method), ["POST", "GET", "DELETE"]);
        else assert.deepEqual(f.requests, []);
    });
});

test("Chromium converts a real PNG and animated WebM/MP4 samples", {
    skip: !process.env.MIDNIGHTCORD_GIF_FIXTURES
}, async () => {
    const runtime = await createGifConvertorRuntime();
    try {
        for (const [file, info] of [
            ["still.png", { width: 37, height: 19, frames: 1, durationMs: 0 }],
            ["clip.webm", { width: 64, height: 48, frames: 8, durationMs: 750 }],
            ["clip.mp4", { width: 64, height: 48, frames: 8, durationMs: 750 }]
        ]) {
            const input = await readFile(join(process.env.MIDNIGHTCORD_GIF_FIXTURES, file));
            const output = await runtime.convert(input, gifConversionInput(input), new AbortController().signal);
            assert.deepEqual(inspectConvertedGif(output), info);
        }
    } finally { await runtime.close(); }
});
