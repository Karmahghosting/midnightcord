/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startImageOptimizerCompanion } from "../image-optimizer-companion.mjs";
import { registerImageOptimizer } from "../image-optimizer.mts";

const source = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=", "base64");
const user = "123456789012345678";

async function setup(t, choose, waitForResize, offerFileDownload) {
    const directory = await mkdtemp(join(tmpdir(), "midnightcord-image-test-"));
    t.after(async () => {
        for (const filename of await readdir(directory)) await unlink(join(directory, filename));
        await rmdir(directory);
    });
    let count = 0;
    const runtime = {
        async resize(image, options) {
            assert.deepEqual(image, source);
            assert.deepEqual(options, { maximum: 1920, format: "image/png", quality: 0.85, background: "#ffffff" });
            count++;
            if (waitForResize) await waitForResize;
            return { width: 1, height: 1, originalWidth: 1, originalHeight: 1, mime: "image/png", image };
        }
    };
    const companion = await startImageOptimizerCompanion(runtime, directory, { port: 0 });
    t.after(companion.close);
    function call(method, pathname, { body, headers = {} } = {}) {
        return new Promise((resolve, reject) => {
            const req = request({
                hostname: "127.0.0.1", port: companion.port, path: pathname, method,
                headers: { Authorization: "Bearer " + companion.code, ...headers }
            }, res => {
                const chunks = [];
                res.on("data", chunk => chunks.push(chunk));
                res.once("error", reject);
                res.once("end", () => {
                    const status = res.statusCode;
                    resolve({ status, ok: status >= 200 && status < 300, text: () => Buffer.concat(chunks).toString() });
                });
            });
            req.once("error", reject);
            req.end(body);
        });
    }

    let command, toggle, accountSwitch, unload;
    const state = {};
    const methods = [];
    const dialog = [];
    const module = registerImageOptimizer({
        settings: { define(schema) {
            state.imageOptimizerEnabled = schema.imageOptimizerEnabled.default;
            toggle = schema.imageOptimizerEnabled.onChange;
            return state;
        } },
        commands: { register(spec) { command = spec; } },
        async sleep() {},
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; },
        ui: {
            offerFileDownload,
            async showSheet(sheet) {
                dialog.push(sheet);
                return choose?.({ accountSwitch, unload, toggle, state }) ?? 0;
            }
        },
        fetch(url, { method, body, headers }) {
            assert.match(url, /^http:\/\/127\.0\.0\.1:43921\/v1\/image/);
            methods.push(method);
            return call(method, new URL(url).pathname, { body, headers });
        }
    }, { enabled: true });

    async function run(options = {}) {
        const replies = [];
        const returned = await command.execute("", {
            currentUserId: user,
            options: {
                image: { filename: "image.png", data: new Uint8Array(source) },
                code: companion.code, format: "image/png", ...options
            },
            reply(message) { replies.push(message); return "local"; }
        });
        assert.equal(returned, undefined, "a returned message would be sent to the channel");
        return replies;
    }
    return { directory, module, run, methods, dialog, call, count: () => count };
}

test("exports only after confirmation and preserves a file with the same name", async t => {
    const view = await setup(t);
    assert.equal(view.module.title, "ImageOptimizer");
    await writeFile(join(view.directory, "image-optimisee.png"), "original copy");
    assert.match((await view.run()).at(-1), /image-optimisee-2\.png/);
    assert.deepEqual(view.methods, ["POST", "GET", "PUT", "DELETE"]);
    assert.equal(view.count(), 1);
    assert.match(view.dialog[0].text, /1 × 1 → 1 × 1/);
    assert.equal(await readFile(join(view.directory, "image-optimisee.png"), "utf8"), "original copy");
    assert.deepEqual(await readFile(join(view.directory, "image-optimisee-2.png")), source);
});

test("cancel, account change and unload leave no output file", async t => {
    for (const outcome of [() => 1, ({ accountSwitch }) => { accountSwitch("234567890123456789"); return 0; },
        ({ unload }) => { unload(); return 0; }]) {
        const view = await setup(t, outcome);
        assert.deepEqual(await view.run(), ["Préparation locale de l’image…"]);
        assert.deepEqual(view.methods, ["POST", "GET", "DELETE"]);
        assert.deepEqual(await readdir(view.directory), []);
    }
});

test("rejects malformed or animated files before sending to localhost", async t => {
    const view = await setup(t);
    await view.run({ code: "wrong" });
    await view.run({ taille: 4097 });
    await view.run({ image: { filename: "animated.gif", data: Uint8Array.from(Buffer.from("GIF89a000000")) } });
    assert.deepEqual(view.methods, []);
    assert.deepEqual(await readdir(view.directory), []);
});

test("companion requires a loopback host and paired client; job ids cannot name files", async t => {
    const view = await setup(t);
    assert.equal((await view.call("POST", "/v1/image", { headers: { Origin: "https://example.invalid" } })).status, 403);
    assert.equal((await view.call("POST", "/v1/image", { headers: { Host: "example.invalid" } })).status, 403);
    assert.equal((await view.call("POST", "/v1/image", { headers: { Authorization: "Bearer invalid" } })).status, 401);
    assert.equal((await view.call("PUT", "/v1/image/..%2Fnote.txt")).status, 404);
    assert.equal(view.count(), 0);
});

test("the companion acknowledges a slow job promptly and only exports a finished copy", async t => {
    let release;
    const view = await setup(t, undefined, new Promise(resolve => { release = resolve; }));
    const response = await view.call("POST", "/v1/image", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            data: source.toString("base64url"), filename: "image.png", maximum: 1920,
            format: "image/png", quality: 0.85, background: "#ffffff"
        })
    });
    try {
        assert.equal(response.status, 202);
        const job = "/v1/image/" + JSON.parse(response.text()).id;
        assert.equal((await view.call("GET", job)).status, 202);
        assert.equal((await view.call("PUT", job)).status, 425);
        assert.deepEqual(await readdir(view.directory), []);
        release();
        assert.equal((await view.call("GET", job)).status, 200);
        assert.equal((await view.call("PUT", job)).status, 200);
        assert.deepEqual(await readFile(join(view.directory, "image-optimisee.png")), source);
    } finally { release(); }
});

test("uses a candidate host's native save dialog for the validated local bytes", async t => {
    const native = [];
    const view = await setup(t, undefined, undefined, async options => {
        native.push(options);
        return "saved";
    });
    const output = await view.run();
    assert.match(output.at(-1), /Copie optimisée enregistrée/);
    assert.deepEqual(view.methods, ["POST", "GET", "GET", "DELETE"]);
    assert.equal(view.dialog[0].options[0], "Choisir un fichier de destination");
    assert.deepEqual(native, [{ filename: "image-optimisee.png", data: new Uint8Array(source) }]);
    assert.deepEqual(await readdir(view.directory), []);
});

test("cancelled native saves never fall through to the companion directory", async t => {
    const view = await setup(t, undefined, undefined, async () => "cancelled");
    assert.deepEqual(await view.run(), ["Préparation locale de l’image…"]);
    assert.deepEqual(view.methods, ["POST", "GET", "GET", "DELETE"]);
    assert.deepEqual(await readdir(view.directory), []);
    const alternate = await setup(t, () => 1, undefined, async () => assert.fail("This choice belongs to the companion"));
    await alternate.run();
    assert.deepEqual(alternate.methods, ["POST", "GET", "PUT", "DELETE"]);
    assert.deepEqual(await readdir(alternate.directory), ["image-optimisee.png"]);
});
