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
import { setTimeout as sleep } from "node:timers/promises";

import { startImageOptimizerCompanion } from "../image-optimizer-companion.mjs";
import { registerImageOptimizer } from "../image-optimizer.mts";

const source = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=", "base64");
const user = "123456789012345678";

async function setup(t, choose, waitForResize, offerFileDownload, native, commands = true) {
    const directory = await mkdtemp(join(tmpdir(), "midnightcord-image-test-"));
    t.after(async () => {
        for (const filename of await readdir(directory)) await unlink(join(directory, filename));
        await rmdir(directory);
    });
    let count = 0;
    const runtime = {
        async resize(image, options) {
            assert.deepEqual(image, source);
            assert.deepEqual(options, native?.options ?? { maximum: 1920, format: "image/png", quality: 0.85, background: "#ffffff" });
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

    let command, toggle, accountSwitch, unload, open;
    const state = {};
    const methods = [];
    const names = [];
    const dialog = [];
    const module = registerImageOptimizer({
        settings: { define(schema) {
            state.imageOptimizerEnabled = schema.imageOptimizerEnabled.default;
            toggle = schema.imageOptimizerEnabled.onChange;
            open = schema.imageOptimizerOpen;
            return state;
        } },
        commands: commands ? { register(spec) { command = spec; } } : undefined,
        fetchBytes: native?.fetchBytes,
        async sleep() {},
        onAccountSwitch(handler) { accountSwitch = handler; },
        onUnload(handler) { unload = handler; },
        ui: {
            offerFileDownload,
            async showSheet(sheet) {
                dialog.push(sheet);
                return choose?.({ accountSwitch, unload, toggle, state }) ?? 0;
            },
            ...native?.ui
        },
        fetch(url, { method, body, headers }) {
            assert.match(url, /^http:\/\/127\.0\.0\.1:43921\/v1\/image/);
            methods.push(method);
            if (method === "POST") names.push(JSON.parse(body).filename);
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
    return { directory, module, run, methods, names, dialog, call, code: companion.code, count: () => count,
        command, open, accountSwitch, unload,
        toggle(enabled) { state.imageOptimizerEnabled = enabled; toggle(enabled); } };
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
        native.push({ filename: options.filename, data: Uint8Array.from(options.data) });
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

const channelId = "323456789012345678";
const messageId = "423456789012345678";
const attachmentId = "523456789012345678";
const originalUrl = "https://cdn.discordapp.com/attachments/" + channelId + "/" + attachmentId + "/photo.png";
const pngOptions = { maximum: 1920, format: "image/png", quality: 0.85, background: "#ffffff" };

function nativeFixture({ pick, pickNamed, fetchBytes, choose, options = pngOptions } = {}) {
    const pages = [];
    const toasts = [];
    const place = { currentUserId: user, channelId };
    let messageAction;
    return {
        options, pages, place, toasts, fetchBytes,
        get action() { return messageAction; },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageInput: true,
            chooseLocalFile: pick,
            chooseLocalFiles: pickNamed,
            ...(choose && { choose }),
            openRevocablePage(spec) {
                const state = { spec, revoked: false };
                pages.push(state);
                return { revoke() { state.revoked = true; } };
            },
            addMessageAction(descriptor) { messageAction = descriptor; return () => { messageAction = undefined; }; },
            toast(text) { toasts.push(text); }
        },
        field(label) {
            const field = pages.at(-1)?.spec.sections.find(section => section.type === "input" && section.label === label);
            assert.ok(field, "Field not found: " + label);
            return field;
        },
        press(label) {
            const button = pages.at(-1)?.spec.sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, "Button not found: " + label);
            button.onPress();
        }
    };
}

function photo(overrides = {}) {
    const image = { id: attachmentId, filename: "photo.png", url: originalUrl, size: source.length, ...overrides };
    return {
        currentUserId: user, channelId, messageId,
        message: { id: messageId, channel_id: channelId, attachments: [image] }
    };
}

async function until(condition) {
    for (let attempt = 0; attempt < 300; attempt++) {
        if (condition()) return;
        await sleep(5);
    }
    assert.fail("Image optimizer did not complete");
}

test("native settings and Backpack configure an image before choosing a file, with no slash command", async t => {
    const picked = Uint8Array.from(source);
    const saves = [];
    let saveBuffer;
    let picks = 0;
    const native = nativeFixture({
        async pick(options) {
            assert.deepEqual(options, { maxBytes: 8 * 1024 * 1024 });
            picks++;
            return picked;
        },
        options: { maximum: 2048, format: "image/jpeg", quality: 0.75, background: "#000000" }
    });
    const view = await setup(t, undefined, undefined, async file => {
        saves.push({ filename: file.filename, data: Uint8Array.from(file.data) });
        saveBuffer = file.data;
        return "saved";
    }, native, false);
    assert.equal(view.command, undefined);
    assert.equal(view.open.title, "Optimiser une image locale");
    view.open.onPress();
    const settingsPage = native.pages.at(-1);
    view.module.buttons[0].onPress();
    assert.equal(settingsPage.revoked, true);
    native.press("Choisir l’image…");
    assert.equal(picks, 0);
    const code = native.field("Code temporaire du compagnon");
    code.onSubmit("invalide");
    assert.equal(picks, 0);
    code.onSubmit(view.code);
    assert.equal(native.field("Changer le code du compagnon").initial, undefined);
    native.field("Côté le plus long (px)").onSubmit("4097");
    assert.equal(native.field("Côté le plus long (px)").initial, "1920");
    native.field("Côté le plus long (px)").onSubmit("2048");
    native.press("JPEG");
    native.field("Qualité (%)").onSubmit("75");
    native.press("Fond JPEG : blanc");
    assert.equal(picks, 0);
    assert.deepEqual(view.methods, []);
    native.press("Choisir l’image…");
    await until(() => native.toasts.includes("Copie optimisée enregistrée."));
    await until(() => native.pages.at(-1).revoked);
    code.onSubmit(view.code);
    assert.equal(picks, 1);
    assert.ok(picked.every(byte => byte === 0));
    assert.deepEqual(view.methods, ["POST", "GET", "GET", "DELETE"]);
    assert.deepEqual(saves, [{ filename: "image-optimisee.png", data: Uint8Array.from(source) }]);
    assert.ok(saveBuffer.every(byte => byte === 0));
    assert.ok(!JSON.stringify({ pages: native.pages, toasts: native.toasts, dialog: view.dialog }).includes(view.code));
});

test("the named picker sends only safe normalized local basenames to the companion", async t => {
    const longStem = "x".repeat(99);
    const cases = [
        ["E\u0301te\u0301 2026.PNG", "Été 2026.png", "Été 2026-optimisee.png"],
        ["C:\\private-folder\\holiday.png", "image", "image-optimisee.png"],
        ["private-folder/holiday.webp", "image", "image-optimisee.png"],
        ["secret\u202egpj.png", "image", "image-optimisee.png"],
        ["holiday:stream.jpeg", "image", "image-optimisee.png"],
        ["NUL.backup.jpg", "image", "image-optimisee.png"],
        ["unknown.gif", "image", "image-optimisee.png"],
        [longStem + "🧪.png", longStem + ".png", longStem + "-optimisee.png"]
    ];
    const selected = cases.map(([filename]) => [{ filename, data: Uint8Array.from(source) }]);
    const saves = [];
    let turns = 0;
    const native = nativeFixture({
        async pickNamed(options) {
            assert.deepEqual(options, { maxBytes: 8 * 1024 * 1024, maxFiles: 1 });
            return selected[turns++];
        },
        pick() { assert.fail("the legacy picker must stay closed when named selection is available"); }
    });
    const view = await setup(t, undefined, undefined, async file => {
        assert.deepEqual(file.data, Uint8Array.from(source));
        saves.push(file.filename);
        return "saved";
    }, native, false);
    for (let index = 0; index < cases.length; index++) {
        view.open.onPress();
        native.field("Code temporaire du compagnon").onSubmit(view.code);
        native.press("PNG");
        native.press("Choisir l’image…");
        await until(() => saves.length === index + 1 && native.pages.at(-1).revoked);
        assert.ok(selected[index][0].data.every(byte => byte === 0));
    }
    assert.deepEqual(view.names, cases.map(([, sent]) => sent));
    assert.deepEqual(saves, cases.map(([, , saved]) => saved));
    assert.doesNotMatch(JSON.stringify(view.dialog), /private-folder|holiday:stream/u);
});

test("named picker cancellation and invalid batches never reopen the legacy picker", async t => {
    const bytes = [Uint8Array.from(source), Uint8Array.from(source)];
    const responses = [null, bytes.map(data => ({ filename: "image.png", data }))];
    let picks = 0;
    const native = nativeFixture({
        async pickNamed() { picks++; return responses.shift(); },
        pick() { assert.fail("the legacy picker must not reopen"); }
    });
    const view = await setup(t, undefined, undefined, undefined, native, false);
    for (let attempt = 0; attempt < 2; attempt++) {
        view.open.onPress();
        native.field("Code temporaire du compagnon").onSubmit(view.code);
        native.press("Choisir l’image…");
        await until(() => picks === attempt + 1 && native.pages.at(-1).revoked);
    }
    assert.deepEqual(view.methods, []);
    assert.ok(bytes.every(data => data.every(byte => byte === 0)));
});

test("message menu processes only the visible original CDN attachment explicitly selected", async t => {
    const chosen = photo();
    const secondId = "623456789012345678";
    const second = { id: secondId, filename: "deux.png", url: "https://cdn.discordapp.com/attachments/" + channelId + "/" + secondId + "/deux.png", size: source.length };
    chosen.message.attachments.push(second);
    const fetched = [];
    const bytes = Uint8Array.from(source);
    const native = nativeFixture({
        async fetchBytes(url, options) { fetched.push([url, options]); return { status: 200, body: bytes }; },
        async choose(sheet) {
            assert.deepEqual(sheet.options, ["photo.png", "deux.png"]);
            return 1;
        }
    });
    const view = await setup(t, undefined, undefined, undefined, native);
    assert.equal(view.open, undefined);
    const action = native.action;
    assert.equal(action.visible(chosen), true);
    for (const hidden of [photo({ is_spoiler: true }), photo({ url: "https://example.invalid/photo.png" }),
        { ...photo(), channelId: "723456789012345678" }, photo({ size: 8 * 1024 * 1024 + 1 }), photo({ filename: "spoofed.jpg" })]) {
        assert.equal(action.visible(hidden), false);
        action.onPress(hidden);
    }
    assert.deepEqual(native.pages, []);
    assert.deepEqual(fetched, []);
    action.onPress(chosen);
    native.field("Code temporaire du compagnon").onSubmit(view.code);
    native.press("PNG");
    assert.deepEqual(fetched, []);
    native.press("Préparer une copie");
    await until(() => native.pages.at(-1).revoked && view.methods.includes("DELETE"));
    assert.deepEqual(fetched, [[second.url, { maxBytes: source.length }]]);
    assert.ok(bytes.every(byte => byte === 0));
    assert.deepEqual(view.methods, ["POST", "GET", "PUT", "DELETE"]);
    assert.deepEqual(await readFile(join(view.directory, "deux-optimisee.png")), source);
    view.unload();
    assert.equal(native.action, undefined);
});

test("discards a late file or CDN response after a switch, attachment change or disable", async t => {
    for (const reason of ["account", "named account", "attachment", "disable"]) {
        const response = Promise.withResolvers();
        const started = Promise.withResolvers();
        const bytes = Uint8Array.from(source);
        const native = nativeFixture(reason === "attachment" ? {
            fetchBytes() { started.resolve(); return response.promise; }
        } : reason === "named account" ? {
            pickNamed() { started.resolve(); return response.promise; }
        } : {
            pick() { started.resolve(); return response.promise; }
        });
        const view = await setup(t, undefined, undefined, undefined, native);
        const message = photo();
        if (reason === "attachment") native.action.onPress(message);
        else view.open.onPress();
        native.field("Code temporaire du compagnon").onSubmit(view.code);
        native.press(reason === "attachment" ? "Préparer une copie" : "Choisir l’image…");
        await started.promise;
        if (reason === "account" || reason === "named account") view.accountSwitch("234567890123456789");
        else if (reason === "attachment") message.message.attachments[0].is_spoiler = true;
        else view.toggle(false);
        response.resolve(reason === "attachment" ? { status: 200, body: bytes }
            : reason === "named account" ? [{ filename: "image.PNG", data: bytes }] : bytes);
        await until(() => bytes.every(byte => byte === 0));
        assert.deepEqual(view.methods, []);
        assert.ok(native.pages.every(page => page.revoked));
        assert.ok(!native.toasts.some(toast => toast.includes("enregistrée")));
    }
});

test("cancelling native image processing retires its companion job without exporting", async t => {
    const resize = Promise.withResolvers();
    const native = nativeFixture({ pick: async () => Uint8Array.from(source) });
    const view = await setup(t, undefined, resize.promise, undefined, native);
    try {
        view.open.onPress();
        native.field("Code temporaire du compagnon").onSubmit(view.code);
        native.press("PNG");
        native.press("Choisir l’image…");
        await until(() => view.count() === 1 && view.methods.includes("GET"));
        native.press("Annuler");
        await until(() => view.methods.includes("DELETE"));
        assert.ok(native.pages.every(page => page.revoked));
        resize.resolve();
        assert.equal(view.methods.includes("PUT"), false);
        assert.deepEqual(view.dialog, []);
        assert.deepEqual(await readdir(view.directory), []);
    } finally { resize.resolve(); }
});
