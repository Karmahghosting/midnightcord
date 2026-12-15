/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerImageOptimizer } from "../image-optimizer.mts";
import { createLocalImageOptimizer } from "../image-optimizer-local.mts";

const user = "123456789012345678";
const library = { url: "https://midnightcord.fr/assets/Midnightcord-Native-Image-Viewer-x64.dll", sha256: "a".repeat(64) };
const maxBytes = 8 * 1024 * 1024;
const chunkBytes = 192 * 1024;

function staticPng(width, height) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    const chunk = (name, data) => {
        const whole = Buffer.alloc(data.length + 12);
        whole.writeUInt32BE(data.length, 0);
        whole.write(name, 4);
        data.copy(whole, 8);
        let crc = ~0;
        for (const byte of whole.subarray(4, -4)) {
            crc ^= byte;
            for (let bit = 0; bit < 8; ++bit) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
        }
        whole.writeUInt32BE((~crc) >>> 0, whole.length - 4);
        return whole;
    };
    const pixels = Buffer.alloc(height * (width * 4 + 1), 0);
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
        chunk("IDAT", deflateSync(pixels, { level: 0 })), chunk("IEND", Buffer.alloc(0))]);
}

function hostFixture({ pending = false, changeReceipt = result => result, changeChunk = chunk => chunk, choose } = {}) {
    const width = 300, height = 240;
    const source = staticPng(width, height);
    const input = Uint8Array.from(source);
    const exports = [];
    const saves = [];
    const notices = [];
    let active = user;
    let panel, closed, button, onAccountSwitch;
    let wake;
    const calls = {
        async load(url, sha) { assert.deepEqual({ url, sha256: sha }, library); return 5; },
        call(id, name, input) {
            assert.equal(id, 5);
            exports.push(name);
            if (name.endsWith("_info")) {
                assert.equal(input, "IO1");
                return JSON.stringify({ version: 1, maximumBytes: maxBytes, chunkBytes });
            }
            if (name.endsWith("_start")) {
                const newline = input.indexOf("\n");
                assert.equal(input.slice(0, newline), "IO1 1920 png 85 white");
                assert.deepEqual(Buffer.from(input.slice(newline + 1), "base64"), source);
                return '{"id":"21"}';
            }
            if (name.endsWith("_poll")) {
                assert.equal(input, "21");
                return JSON.stringify(changeReceipt({
                    status: "ready", format: "png", width, height, originalWidth: width,
                    originalHeight: height, bytes: source.length
                }));
            }
            if (name.endsWith("_read")) {
                const [ticket, offset] = input.split(" ");
                assert.equal(ticket, "21");
                assert.equal(Number(offset) % chunkBytes, 0);
                return JSON.stringify(changeChunk({ offset: Number(offset),
                    data: source.subarray(+offset, Number(offset) + chunkBytes).toString("base64") }));
            }
            assert.equal(name, "midnightcord_optimize_cancel");
            assert.equal(input, "21");
            return '{"revoked":true}';
        }
    };
    const ui = {
        supportsRevocablePageInput: true,
        supportsRevocablePageOnClose: true,
        currentPlace: () => ({ currentUserId: active, channelId: null }),
        openRevocablePage(page) { panel = page; return { revoke() { page.onClose?.(); } }; },
        chooseLocalFiles: async () => [{ filename: "image.png", data: input }],
        async showSheet(sheet) { assert.match(sheet.text, /300 × 240 → 300 × 240/); return choose?.() ?? 0; },
        async offerFileDownload({ filename, data }) { saves.push({ filename, data: Buffer.from(data) }); return "saved"; },
        toast(text) { notices.push(text); }
    };
    const nativeHost = {
        platform: "windows", native: calls,
        sleep(ms) { if (pending && ms === 250) return new Promise(resolve => { wake = resolve; }); return Promise.resolve(); },
    };
    const module = registerImageOptimizer({
        ui,
        settings: { define(schema) { button = schema.imageOptimizerOpen; return { imageOptimizerEnabled: true }; } },
        onAccountSwitch(handler) { onAccountSwitch = handler; }, onUnload() {},
    }, { enabled: true }, createLocalImageOptimizer(nativeHost, library));
    assert.ok(module, "The local path registers without HTTP or commands.");
    return {
        input, source, exports, saves, notices, nativeHost,
        run() {
            assert.equal(button.title, "Optimiser une image locale");
            button.onPress();
            assert.ok(panel.sections.every(section => !section.label?.includes("compagnon")));
            const buttonBy = text => panel.sections.flatMap(section => section.buttons ?? []).find(button => button.label === text);
            buttonBy("PNG").onPress();
            buttonBy("Choisir l’image…").onPress();
            closed = panel.onClose;
        },
        abort() { active = "234567890123456789"; onAccountSwitch(active); wake?.(); },
        dismiss() { closed?.(); wake?.(); },
        waiting() { return typeof wake === "function"; }
    };
}

async function until(condition) {
    for (let count = 0; count < 30 && !condition(); ++count) await setImmediate();
    assert.ok(condition(), "The asynchronous native path did not reach the expected stage.");
}

test("the Windows settings encode and save through the pinned library without the companion", async () => {
    const fixture = hostFixture();
    fixture.run();
    await until(() => fixture.saves.length === 1);
    assert.deepEqual(fixture.saves, [{ filename: "image-optimisee.png", data: fixture.source }]);
    assert.deepEqual(fixture.exports, [
        "midnightcord_optimize_info", "midnightcord_optimize_start", "midnightcord_optimize_poll",
        "midnightcord_optimize_read", "midnightcord_optimize_read", "midnightcord_optimize_cancel",
    ]);
    assert.ok(fixture.input.every(byte => byte === 0));
});

test("the local export is gated by account, current panel, and confirmation", async () => {
    for (const cancel of ["abort", "dismiss"]) {
        const fixture = hostFixture({ pending: true });
        fixture.run();
        await until(fixture.waiting);
        fixture[cancel]();
        await until(() => fixture.exports.includes("midnightcord_optimize_cancel"));
        assert.deepEqual(fixture.saves, []);
        assert.ok(!fixture.exports.includes("midnightcord_optimize_read"));
    }
    const unconfirmed = hostFixture({ choose: () => 1 });
    unconfirmed.run();
    await until(() => unconfirmed.exports.includes("midnightcord_optimize_cancel"));
    assert.deepEqual(unconfirmed.saves, []);
});

test("the optimizer rejects mismatched native output type, size and chunk offset before any save", async () => {
    for (const override of [
        { changeReceipt: receipt => ({ ...receipt, format: "jpeg" }) },
        { changeReceipt: receipt => ({ ...receipt, bytes: maxBytes + 1 }) },
        { changeChunk: chunk => ({ ...chunk, offset: chunk.offset + 1 }) },
    ]) {
        const fixture = hostFixture(override);
        fixture.run();
        await until(() => fixture.notices.length > 0);
        assert.equal(fixture.notices.at(-1), "Réponse native invalide.");
        assert.deepEqual(fixture.saves, []);
    }
});

test("the Windows native encoder is offered only for the existing pinned image library", () => {
    const { nativeHost } = hostFixture();
    assert.equal(createLocalImageOptimizer({ ...nativeHost, platform: "linux" }, library), undefined);
    assert.equal(createLocalImageOptimizer(nativeHost, { ...library, sha256: "any" }), undefined);
    assert.equal(createLocalImageOptimizer(nativeHost, { ...library, url: "http://localhost/viewer.dll" }), undefined);
});
