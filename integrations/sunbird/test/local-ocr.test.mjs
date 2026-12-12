/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { base64urlnopad } from "@scure/base";

import { registerLocalOcr } from "../local-ocr.mts";

const endpoint = "http://127.0.0.1:43920/v1/ocr";
const code = "mco1." + "A".repeat(43);
const firstAccount = "123456789012345678";
const secondAccount = "234567890123456789";
const id = "e".repeat(32);
const signature = [137, 80, 78, 71, 13, 10, 26, 10];

function png(width = 1, height = 1, size = 33) {
    const data = new Uint8Array(size + 7).subarray(7);
    data.set(signature);
    const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
    header.setUint32(8, 13);
    header.setUint32(12, 0x49484452);
    header.setUint32(16, width);
    header.setUint32(20, height);
    return { data, filename: "image.png", contentType: "image/png" };
}

function response(status, body) {
    return { status, ok: status >= 200 && status < 300, text: () => JSON.stringify(body) };
}

function fixture({ enabled = true, handle, choose = () => -1, native, commands = true } = {}) {
    let command, switchAccount, unload, toggle, open, elapsed = 0;
    const settings = { localOcrEnabled: false };
    const calls = [];
    const sheets = [];
    const copied = [];
    const waits = [];
    const module = registerLocalOcr({
        settings: {
            define(schema) {
                assert.equal(schema.localOcrEnabled.type, "switch");
                settings.localOcrEnabled = schema.localOcrEnabled.default;
                toggle = schema.localOcrEnabled.onChange;
                open = schema.localOcrOpen;
                return settings;
            }
        },
        commands: commands ? { register(registered) { command = registered; } } : undefined,
        fetchBytes: native?.fetchBytes,
        async fetch(url, request) {
            assert.ok(request.headers.Authorization === "Bearer " + code);
            assert.equal(request.headers.Accept, "application/json");
            let body;
            if (request.method === "POST") {
                assert.equal(url, endpoint);
                assert.equal(request.headers["Content-Type"], "application/json");
                body = JSON.parse(request.body);
            } else {
                assert.equal(url, endpoint + "/" + id);
                assert.equal(request.body, undefined);
            }
            calls.push([request.method, url, body]);
            return handle?.(request.method, body) ?? response(204);
        },
        async sleep(ms) { waits.push(ms); elapsed += ms; },
        ui: {
            async showSheet(sheet) { sheets.push(sheet); return choose(); },
            copy(text) { copied.push(text); },
            ...native?.ui
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled }, () => elapsed);
    return {
        command, module, settings, calls, sheets, copied, waits, switchAccount, unload, open,
        toggle(value) { settings.localOcrEnabled = value; toggle(value); },
        async run(overrides = {}, currentUserId = firstAccount) {
            const replies = [];
            assert.equal(await command.execute("ignored raw options", {
                currentUserId,
                options: { image: png(), code, ...overrides },
                reply(text) { replies.push(text); return "local-id"; }
            }), undefined, "a returned text would post to the channel");
            return replies;
        }
    };
}

test("validates the public command capabilities, opt-in and user file before contacting the companion", async () => {
    assert.equal(registerLocalOcr({ settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture({ enabled: false });
    assert.equal(view.command.name, "midnightcord-ocr");
    assert.equal(view.module.title, "LocalOCR");
    assert.deepEqual(view.command.options.map(option => option.type), ["attachment", "text", "text"]);
    assert.match((await view.run())[0], /Active LocalOCR/);
    view.toggle(true);
    for (const options of [
        { code: "invalid" }, { language: "fra+spa" }, { image: { data: new Uint8Array(33) } },
        { image: png(12_000_001, 1) }, { image: png(1, 1, 4 * 1024 * 1024 + 1) },
        { image: null }
    ]) {
        assert.equal((await view.run(options)).length, 1);
    }
    assert.deepEqual(view.calls, []);
});

test("uploads the selected PNG only to loopback, polls at 1s, removes the job and copies only after a click", async () => {
    let polls = 0;
    const view = fixture({ choose: () => 0, handle(method) {
        if (method === "POST" || (method === "GET" && ++polls === 1)) return response(202, { id });
        if (method === "GET") return response(200, { text: "Bonjour\nHello\uD800", truncated: true });
        assert.equal(method, "DELETE");
        return response(204);
    } });
    const image = png();
    assert.deepEqual(await view.run({ image, language: "fra" }), ["Reconnaissance OCR en cours…", "Texte copié."]);
    assert.deepEqual(view.calls.map(([method]) => method), ["POST", "GET", "GET", "DELETE"]);
    assert.deepEqual(view.calls[0][2], { data: base64urlnopad.encode(image.data), language: "fra" });
    assert.deepEqual(view.waits, [1000, 1000]);
    assert.deepEqual(view.sheets, [{ title: "Texte détecté (tronqué)", text: "Bonjour\nHello", monospace: true, options: ["Copier le texte"] }]);
    assert.deepEqual(view.copied, ["Bonjour\nHello"]);
});

test("limits the poll budget, rejects invalid statuses and bounds escaped JSON responses", async () => {
    const timeout = fixture({ handle: method => method === "DELETE" ? response(204) : response(202, { id }) });
    assert.match((await timeout.run()).at(-1), /dépassé le délai/);
    assert.equal(timeout.waits.reduce((sum, delay) => sum + delay, 0), 105_000);
    assert.equal(timeout.calls.filter(([method]) => method === "GET").length, 104);
    assert.equal(timeout.calls.at(-1)[0], "DELETE");
    assert.deepEqual(timeout.sheets, []);

    for (const invalid of [
        response(202, { id: "../invalid" }),
        response(202, { id: "c".repeat(32) }),
        response(200, { text: "", truncated: 1 }),
        response(200, { text: "X".repeat(32_001), truncated: true }),
        { status: 200, ok: true, text: () => " ".repeat(192_129) },
        { status: 401, ok: false, text() { assert.fail("authentication error body was read"); } }
    ]) {
        const view = fixture({ handle: method => method === "POST" ? response(202, { id }) : method === "GET" ? invalid : response(204) });
        const result = await view.run();
        assert.match(result.at(-1), /invalide|invalide ou expiré|incohérente/);
        assert.deepEqual(view.sheets, []);
        assert.equal(view.calls.at(-1)[0], "DELETE");
    }

    const unit = "\u0001";
    const escaped = fixture({ handle: method => method === "POST" ? response(202, { id })
        : method === "GET" ? response(200, { text: unit.repeat(32_000), truncated: true }) : response(204) });
    await escaped.run();
    assert.equal(escaped.sheets[0].text.length, 32_000);
});

test("keeps one job and deletes a late POST id when the account changes", async () => {
    let finish;
    const view = fixture({ handle: method => method === "POST"
        ? new Promise(resolve => { finish = resolve; })
        : response(204) });
    const first = view.run();
    assert.match((await view.run())[0], /déjà en cours/);
    assert.equal(view.calls.length, 1);
    view.switchAccount(secondAccount);
    finish(response(202, { id }));
    assert.deepEqual(await first, []);
    assert.deepEqual(view.calls.map(([method]) => method), ["POST", "DELETE"]);
    assert.deepEqual(view.sheets, []);
});

test("cancels a known job on unload and prevents clipboard effects after opting out mid-preview", async () => {
    let finishPoll;
    let markPolling;
    const polling = new Promise(resolve => { markPolling = resolve; });
    const view = fixture({ handle(method) {
        if (method === "POST") return response(202, { id });
        if (method === "GET") return new Promise(resolve => { finishPoll = resolve; markPolling(); });
        return response(204);
    } });
    const action = view.run();
    await polling;
    view.unload();
    finishPoll(response(200, { text: "visible", truncated: false }));
    assert.deepEqual(await action, ["Reconnaissance OCR en cours…"]);
    assert.deepEqual(view.calls.map(([method]) => method), ["POST", "GET", "DELETE"]);
    assert.deepEqual(view.sheets, []);

    let finishSheet;
    let markSheet;
    const showing = new Promise(resolve => { markSheet = resolve; });
    const preview = fixture({
        handle: method => method === "POST" ? response(202, { id })
            : method === "GET" ? response(200, { text: "visible", truncated: false }) : response(204),
        choose: () => new Promise(resolve => { finishSheet = resolve; markSheet(); })
    });
    const display = preview.run();
    await showing;
    preview.toggle(false);
    finishSheet(0);
    assert.deepEqual(await display, ["Reconnaissance OCR en cours…"]);
    assert.deepEqual(preview.copied, []);
});

const channelId = "323456789012345678";
const messageId = "423456789012345678";
const attachmentId = "523456789012345678";
const pngUrl = "https://cdn.discordapp.com/attachments/" + channelId + "/" + attachmentId + "/test.png";

function nativeSet({ pick, fetchBytes, choose = () => 0 } = {}) {
    const pages = [];
    const toasts = [];
    const place = { currentUserId: firstAccount, channelId };
    let action;
    return {
        pages, toasts, place, fetchBytes,
        get action() { return action; },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageInput: true,
            openRevocablePage(spec) {
                const state = { spec, revoked: false };
                pages.push(state);
                return { revoke() { state.revoked = true; } };
            },
            async choose(sheet) { return choose(sheet); },
            chooseLocalFile: pick,
            addMessageAction(descriptor) { action = descriptor; return () => { action = undefined; }; },
            toast(text) { toasts.push(text); }
        }
    };
}

function photo(overrides = {}) {
    const attachment = { id: attachmentId, filename: "test.png", url: pngUrl, size: 33, ...overrides };
    return {
        currentUserId: firstAccount, channelId, messageId,
        message: { id: messageId, channel_id: channelId, attachments: [attachment] }
    };
}

const ready = method => method === "POST" ? response(202, { id })
    : method === "GET" ? response(200, { text: "Bonjour", truncated: false }) : response(204);
const flush = () => new Promise(resolve => setImmediate(resolve));

test("native settings and Backpack read a PNG on request with no slash command", async () => {
    const image = png().data;
    const expected = base64urlnopad.encode(image);
    let pickerCalls = 0;
    const native = nativeSet({ async pick(options) {
        assert.deepEqual(options, { maxBytes: 4 * 1024 * 1024 });
        pickerCalls++;
        return image;
    }, choose: () => 1 });
    const view = fixture({ native, commands: false, handle(method, body) {
        if (method === "POST") {
            assert.deepEqual(body, { data: expected, language: "fra" });
            assert.ok(image.every(byte => byte === 0));
        }
        return ready(method);
    } });
    assert.equal(view.command, undefined);
    assert.equal(view.open.title, "Lire le texte d’un PNG");
    view.open.onPress();
    const settingsPage = native.pages.at(-1);
    view.module.buttons[0].onPress();
    assert.equal(settingsPage.revoked, true);
    settingsPage.spec.sections[0].onSubmit(code);
    const input = native.pages.at(-1).spec.sections[0];
    assert.equal(input.initial, undefined);
    input.onSubmit("mauvais code");
    assert.equal(pickerCalls, 0);
    input.onSubmit(code);
    await flush();
    assert.equal(pickerCalls, 1);
    assert.deepEqual(view.calls.map(([method]) => method), ["POST", "GET", "DELETE"]);
    const result = native.pages.at(-1);
    assert.equal(result.spec.title, "Texte détecté");
    assert.equal(result.spec.sections[0].text, "Bonjour");
    assert.deepEqual(view.copied, []);
    const copy = result.spec.sections[1].buttons[0];
    input.onSubmit(code);
    await flush();
    assert.equal(pickerCalls, 1);
    copy.onPress();
    assert.deepEqual(view.copied, ["Bonjour"]);
    view.switchAccount(secondAccount);
    assert.equal(result.revoked, true);
    copy.onPress();
    assert.deepEqual(view.copied, ["Bonjour"]);
    assert.ok(!JSON.stringify({ pages: native.pages, toasts: native.toasts }).includes(code));
});

test("declared CDN fetching reads only the visible attachment the user selected", async () => {
    const bytes = png().data;
    const first = photo();
    const second = { id: "623456789012345678", url: "https://cdn.discordapp.com/attachments/" + channelId + "/623456789012345678/other.png", filename: "other.png", size: 33 };
    first.message.attachments.push(second);
    const reads = [];
    const native = nativeSet({ async fetchBytes(url, options) {
        reads.push([url, options]);
        return { status: 200, body: bytes };
    }, choose(sheet) { return sheet.title === "Image PNG à lire" ? 1 : 0; } });
    const view = fixture({ native, handle: ready });
    const action = native.action;
    assert.equal(action.visible(first), true);
    for (const hidden of [photo({ is_spoiler: true }), photo({ url: "https://example.com/image.png" }),
        photo({ id: "723456789012345678" }), { ...photo(), channelId: "823456789012345678" }, photo({ size: 4_194_305 })]) {
        assert.equal(action.visible(hidden), false);
        action.onPress(hidden);
    }
    assert.deepEqual(native.pages, []);
    action.onPress(first);
    assert.equal(reads.length, 0);
    native.pages.at(-1).spec.sections[0].onSubmit(code);
    await flush();
    assert.deepEqual(reads, [[second.url, { maxBytes: 33 }]]);
    assert.ok(bytes.every(byte => byte === 0));
    assert.deepEqual(view.calls.map(([method]) => method), ["POST", "GET", "DELETE"]);
    view.unload();
    assert.equal(native.action, undefined);
    assert.equal(native.pages.at(-1).revoked, true);
});

test("PNG data arriving after the account or visible attachment changes is discarded", async () => {
    for (const change of ["account", "attachment"]) {
        const image = png().data;
        const download = Promise.withResolvers();
        const native = nativeSet({ fetchBytes: () => download.promise });
        const view = fixture({ native });
        const target = photo();
        native.action.onPress(target);
        native.pages.at(-1).spec.sections[0].onSubmit(code);
        await flush();
        if (change === "account") view.switchAccount(secondAccount);
        else target.message.attachments[0].is_spoiler = true;
        download.resolve({ status: 200, body: image });
        await flush();
        assert.ok(image.every(byte => byte === 0));
        assert.deepEqual(view.calls, []);
        assert.ok(native.pages.every(page => page.revoked));
        view.unload();
    }
});

test("cancelling native OCR discards a late result and closes the companion job", async () => {
    const poll = Promise.withResolvers();
    const native = nativeSet({ pick: async () => png().data });
    const view = fixture({ native, handle: method => method === "GET" ? poll.promise : ready(method) });
    view.open.onPress();
    native.pages.at(-1).spec.sections[0].onSubmit(code);
    await flush();
    const progress = native.pages.at(-1);
    assert.equal(progress.spec.sections[1].buttons[0].label, "Annuler la lecture");
    progress.spec.sections[1].buttons[0].onPress();
    assert.equal(progress.revoked, true);
    poll.resolve(ready("GET"));
    await flush();
    assert.deepEqual(view.calls.map(([method]) => method), ["POST", "GET", "DELETE"]);
    assert.ok(native.pages.every(page => page.revoked));
    assert.deepEqual(view.copied, []);
});
