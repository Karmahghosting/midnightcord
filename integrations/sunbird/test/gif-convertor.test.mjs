/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

import gifenc from "gifenc";

import { createGifConvertorRuntime, startGifConvertorCompanion } from "../gif-convertor-companion.mjs";
import { gifConversionInput, inspectConvertedGif } from "../gif-convertor-policy.mts";
import { registerGifConvertor } from "../gif-convertor.mts";

const source = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=", "base64");
const userId = "123456789012345678";
const otherId = "223456789012345678";
const gif = gifenc.GIFEncoder();
gif.writeFrame(Uint8Array.from([0]), 1, 1, { palette: [[255, 0, 0], [0, 0, 0]] });
gif.finish();
const encoded = Buffer.from(gif.bytes());

async function fixture(t, { choose, download, tamper, folder = true, enabled = true } = {}) {
    const directory = folder ? await mkdtemp(join(tmpdir(), "midnightcord-gif-test-")) : undefined;
    const companion = await startGifConvertorCompanion({ async convert(input, mime) {
        assert.deepEqual(input, source);
        assert.equal(mime, "image/png");
        return encoded;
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
    let command, switchAccount;
    const host = {
        settings: { define(schema) { return { gifConvertorEnabled: schema.gifConvertorEnabled.default }; } },
        commands: { register(spec) { command = spec; } },
        ui: {
            offerFileDownload: download,
            async showSheet(sheet) { sheets.push(sheet); return choose?.(sheet, switchAccount) ?? 0; }
        },
        sleep: () => setTimeout(1),
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload() { },
        async fetch(url, init) {
            assert.match(url, /^http:\/\/127\.0\.0\.1:43922\/v1\/gif(?:\/|$)/);
            requests.push({ path: new URL(url).pathname, method: init.method });
            const response = await fetch(url.replace(":43922/", `:${companion.port}/`), init);
            const text = await response.text();
            return { status: response.status, ok: response.ok, text: () => tamper?.(url, text) ?? text };
        }
    };
    registerGifConvertor(host, { enabled });

    async function run(options = {}) {
        const returned = await command.execute("", {
            currentUserId: userId,
            options: { fichier: { filename: "image.png", data: source }, code: companion.code, ...options },
            reply(value) { replies.push(value); return "local"; }
        });
        assert.equal(returned, undefined, "a returned command result could be sent to a Discord channel");
    }
    return { directory, companion, run, requests, replies, sheets };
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
