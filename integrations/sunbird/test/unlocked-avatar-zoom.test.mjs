/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";
import { crc32, deflateSync, inflateSync } from "node:zlib";

import { registerUnlockedAvatarZoom } from "../unlocked-avatar-zoom.mts";
import { avatarBounds, cropAvatarPng, decodeAvatarPng, maxAvatarFile } from "../unlocked-avatar-zoom-png.mts";

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const account = "123456789012345678";
const library = { cached: true, sha256: "a".repeat(64) };
const pause = async () => {};
const settle = () => new Promise(resolve => setImmediate(resolve));

function chunk(type, data) {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    bytes.set(data, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
}

function png({ width = 32, height = 16, color = 6, interlaced = false, extra = [], pixels, badCheck = false } = {}) {
    const head = Buffer.alloc(13);
    head.writeUInt32BE(width);
    head.writeUInt32BE(height, 4);
    head.set([8, color, 0, 0, Number(interlaced)], 8);
    const raw = pixels ?? Buffer.alloc((width * 4 + 1) * height);
    if (!pixels) for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        raw.set([x, y, x + y, 255 - x], y * (width * 4 + 1) + x * 4 + 1);
    }
    const zipped = deflateSync(raw);
    if (badCheck) zipped[zipped.length - 1] ^= 1;
    return Uint8Array.from(Buffer.concat([
        signature, chunk("IHDR", head), ...extra, chunk("IDAT", zipped.subarray(0, 5)),
        chunk("IDAT", zipped.subarray(5)), chunk("IEND", Buffer.alloc(0))
    ]));
}

function readCrop(output) {
    const data = Buffer.from(output);
    assert.deepEqual(data.subarray(0, 8), signature);
    const chunks = [];
    const encoded = [];
    for (let i = 8; i < data.length;) {
        const length = data.readUInt32BE(i);
        const end = i + length + 8;
        assert.equal(data.readUInt32BE(end), crc32(data.subarray(i + 4, end)));
        const name = data.toString("ascii", i + 4, i + 8);
        chunks.push(name);
        if (name === "IDAT") encoded.push(data.subarray(i + 8, end));
        i = end + 4;
    }
    assert.deepEqual(chunks, ["IHDR", ...encoded.map(() => "IDAT"), "IEND"]);
    assert.equal(data.readUInt32BE(16), data.readUInt32BE(20));
    return { size: data.readUInt32BE(16), pixels: inflateSync(Buffer.concat(encoded)) };
}

test("crops source pixels with alpha at center, edges and 16x and strips metadata", async () => {
    const input = png({ extra: [chunk("tEXt", Buffer.from("Source\0private"))] });
    const image = await decodeAvatarPng(input, pause);
    for (const [zoom, horizontal, vertical, size, x, y] of [[1, 5, 5, 16, 8, 0], [4, 0, 10, 4, 0, 12], [16, 10, 10, 1, 31, 15]]) {
        const frame = { zoom, horizontal, vertical };
        assert.deepEqual(avatarBounds(image, frame), { size, x, y });
        const output = readCrop(await cropAvatarPng(image, frame, pause));
        assert.equal(output.size, size);
        assert.equal(output.pixels.length, size * (size * 4 + 1));
        assert.deepEqual([...output.pixels.subarray(0, 5)], [0, x, y, x + y, 255 - x]);
    }
    await assert.rejects(cropAvatarPng(image, { zoom: 17, horizontal: 5, vertical: 5 }, pause));
    await assert.rejects(cropAvatarPng(image, { zoom: 2, horizontal: -1, vertical: 5 }, pause));
});

test("reconstructs all five PNG filter modes and yields when decoding larger files", async () => {
    const pixels = Buffer.from([
        0, 10, 20, 30,
        1, 10, 10, 10,
        2, 1, 1, 1,
        3, 5, 5, 5,
        4, 2, 2, 2
    ]);
    const decoded = await decodeAvatarPng(png({ width: 3, height: 5, color: 0, pixels }), pause);
    assert.deepEqual([...decoded.rows], [
        0, 10, 20, 30, 0, 10, 20, 30, 0, 11, 21, 31, 0, 10, 20, 30, 0, 12, 22, 32
    ]);
    let calls = 0;
    const bigger = png({ width: 512, height: 512 });
    const large = await decodeAvatarPng(bigger, async () => { calls++; });
    assert.ok(calls > 3);
    const output = readCrop(await cropAvatarPng(large, { zoom: 2, horizontal: 5, vertical: 5 }, pause));
    assert.equal(output.size, 256);
    assert.equal(output.pixels.length, 256 * (256 * 4 + 1));
    assert.deepEqual([...output.pixels.subarray(-4)], [127, 127, 254, 128]);
});

test("refuses bad checksums, malformed scanlines, decompression overflow, animation and unsupported PNG layouts", async () => {
    const corrupt = png();
    corrupt[21] ^= 1;
    for (const data of [
        corrupt, png().subarray(0, -1), png({ badCheck: true }), png({ interlaced: true }), png({ color: 3 }),
        png({ extra: [chunk("acTL", Buffer.alloc(8))] }), png({ extra: [chunk("tRNS", Buffer.alloc(1))] }),
        png({ width: 1, height: 1, pixels: Buffer.from([5, 0, 0, 0, 0]) }),
        png({ width: 1, height: 1, pixels: Buffer.alloc(300_000) }),
        png({ width: 4097, height: 2, pixels: Buffer.alloc(0) }),
        png({ width: 2000, height: 2000, pixels: Buffer.alloc(0) }),
        new Uint8Array(maxAvatarFile + 1)
    ]) await assert.rejects(decodeAvatarPng(data, pause));
});

function fixture({ viewer = true, choose = async () => png(), maximum = 16, enabled = true, delay = pause, profile, confirm } = {}) {
    const pages = [], saves = [], calls = [], notices = [];
    let switched, unload, schema;
    const state = { account };
    const host = {
        platform: "windows",
        discord: { foregroundUser: () => state.account, ...profile },
        sleep: delay,
        onAccountSwitch(fn) { switched = fn; },
        onUnload(fn) { unload = fn; },
        settings: { define(spec) {
            schema = spec;
            return Object.fromEntries(Object.entries(spec).map(([key, value]) => [key, value.default]));
        } },
        native: {
            async loadCached(hash) { assert.equal(hash, library.sha256); return 42; },
            call(id, entry, data) {
                calls.push({ id, entry, data });
                return JSON.stringify({ id: "123" });
            }
        },
        ui: {
            supportsRevocablePageOnClose: true,
            choose: confirm,
            async chooseLocalFile(options) { assert.equal(options.maxBytes, maxAvatarFile); return choose(); },
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false, revoke() { page.revoked = true; spec.onClose(); } };
                pages.push(page);
                return page;
            },
            async offerFileDownload(file) { saves.push(structuredClone(file)); return "saved"; },
            toast(message) { notices.push(message); }
        }
    };
    const module = registerUnlockedAvatarZoom(host, viewer ? library : null, { enabled, zoomMultiplier: maximum });
    function button(label) { return pages.at(-1)?.sections.flatMap(s => s.buttons ?? []).find(b => b.label === label); }
    return {
        module, state, host, schema, pages, saves, calls, notices, button, unload,
        switch(id) { state.account = id; switched(id); },
        async start() { module.buttons[0].onPress(); await settle(); },
        async press(label) { button(label).onPress(); await settle(); }
    };
}

const patchSupport = {
    canPatchForForeground: path => path === "/users/@me",
    patchForForeground: () => assert.fail("unexpected profile write")
};
const success = { ok: true, status: 200, text: () => JSON.stringify({ id: account, avatar: "a".repeat(32) }) };
const apply = "Appliquer à mon profil";

test("the native profile patch sends just the confirmed square, once, to the active account", async () => {
    const confirmations = [], calls = [];
    const f = fixture({
        profile: { ...patchSupport, async patchForForeground(...args) { calls.push(args); return success; } },
        async confirm(spec) { confirmations.push(spec); return 1; }
    });
    await f.start();
    const stale = f.button(apply);
    await f.press("Zoom +");
    stale.onPress();
    await f.press("Aperçu du cadrage");
    const image = f.calls[0].data.split("\n")[1];
    assert.deepEqual(calls, []);
    assert.deepEqual(confirmations, []);
    const button = f.button(apply);
    button.onPress();
    button.onPress();
    await settle();
    assert.equal(confirmations.length, 1);
    assert.ok(confirmations[0].message.includes(account));
    assert.equal(confirmations[0].options[1].danger, true);
    assert.deepEqual(calls, [[account, "/users/@me", { avatar: "data:image/png;base64," + image }]]);
    assert.equal(readCrop(Buffer.from(image, "base64")).size, 8);
    assert.ok(f.pages.at(-1).revoked);
    assert.deepEqual(f.saves, []);
    assert.deepEqual(f.notices, ["Avatar Discord mis à jour."]);
});

test("profile changes require explicit SDK support, a confirmation and a still-current crop", async () => {
    for (const profile of [undefined, { ...patchSupport, canPatchForForeground: () => false }, { patchForForeground() {} }]) {
        const f = fixture({ profile, confirm: async () => 1 });
        await f.start();
        assert.equal(f.button(apply), undefined);
        assert.ok(f.button("Enregistrer le PNG"));
    }
    for (const scenario of ["cancel", "permission", "switch", "close", "settings", "unload"]) {
        const gate = Promise.withResolvers();
        const calls = [];
        let allowed = true;
        const f = fixture({
            profile: { canPatchForForeground: () => allowed, async patchForForeground(...args) { calls.push(args); return success; } },
            confirm: () => gate.promise
        });
        await f.start();
        await f.press(apply);
        if (scenario === "permission") allowed = false;
        if (scenario === "switch") { f.switch("223456789012345678"); f.switch(account); }
        if (scenario === "close") f.pages.at(-1).revoke();
        if (scenario === "settings") f.schema.unlockedAvatarZoomEnabled.onChange();
        if (scenario === "unload") f.unload();
        gate.resolve(scenario === "cancel" ? 0 : 1);
        await settle();
        assert.deepEqual(calls, []);
        assert.deepEqual(f.notices, []);
    }
});

test("refused, throttled or unverified patches keep the crop available for local export", async () => {
    for (const reply of [
        { status: 403, ok: false }, { status: 429 },
        { ...success, text: () => JSON.stringify({ avatar: "a".repeat(32), id: "223456789012345678" }) },
        { ...success, text: () => JSON.stringify({ id: account, avatar: "bad" }) }
    ]) {
        const f = fixture({ profile: { ...patchSupport, async patchForForeground() { return reply; } }, confirm: async () => 1 });
        await f.start();
        await f.press(apply);
        assert.match(f.notices.at(-1), reply.status === 429 ? /limite/ : /pas confirmé/);
        assert.equal(f.pages.at(-1).revoked, false);
        await f.press("Enregistrer le PNG");
        assert.equal(f.saves.length, 1);
    }
});

test("the optional viewer receives the exact exported square and all saves need an explicit action", async () => {
    const source = png();
    const f = fixture({ choose: async () => source });
    assert.deepEqual(f.calls, []);
    await f.start();
    assert.ok(source.every(byte => byte === 0));
    const stale = f.button("Enregistrer le PNG");
    await f.press("Zoom 16×");
    await f.press("Droite");
    stale.onPress();
    await f.press("Aperçu du cadrage");
    assert.deepEqual(f.saves, []);
    assert.equal(f.calls[0].id, 42);
    assert.equal(f.calls[0].entry, "midnightcord_image_open");
    const [header, data] = f.calls[0].data.split("\n");
    assert.equal(header, "IZ1 1 50 0.5 0");
    await f.press("Enregistrer le PNG");
    assert.equal(f.calls[1].entry, "midnightcord_image_close");
    assert.equal(f.calls[1].data, "123");
    assert.equal(f.saves[0].filename, "avatar.png");
    assert.deepEqual(Buffer.from(f.saves[0].data), Buffer.from(data, "base64"));
    assert.deepEqual([...readCrop(f.saves[0].data).pixels], [0, 19, 8, 27, 236]);
    assert.ok(f.pages.every(page => page.revoked));
    f.unload();
});

test("export remains local without the viewer and unsupported hosts register no editor", async () => {
    const f = fixture({ viewer: false, maximum: 100 });
    await f.start();
    assert.equal(f.schema.unlockedAvatarZoomMultiplier.default, 4);
    assert.ok(f.button("Zoom 4×"));
    assert.equal(f.button("Aperçu du cadrage"), undefined);
    await f.press("Enregistrer le PNG");
    assert.equal(readCrop(f.saves[0].data).size, 16);
    assert.deepEqual(f.calls, []);
    assert.equal(registerUnlockedAvatarZoom({ ...f.host, discord: {} }), undefined);
    assert.equal(registerUnlockedAvatarZoom({ ...f.host, ui: { ...f.host.ui, supportsRevocablePageOnClose: false } }), undefined);
    f.unload();
});

test("revoked pages, disabled settings, absent or changed accounts and stale file selections cannot save", async () => {
    const source = Promise.withResolvers();
    const late = fixture({ choose: () => source.promise });
    await late.start();
    late.switch(null);
    const file = png();
    source.resolve(file);
    await settle();
    assert.ok(file.every(byte => byte === 0));
    assert.deepEqual(late.pages, []);
    await late.start();
    assert.deepEqual(late.pages, []);
    for (const change of ["close", "switch", "settings", "unload"]) {
        const f = fixture();
        await f.start();
        const save = f.button("Enregistrer le PNG");
        await f.press("Aperçu du cadrage");
        if (change === "close") f.pages.at(-1).onClose();
        if (change === "switch") f.switch("223456789012345678");
        if (change === "settings") f.schema.unlockedAvatarZoomEnabled.onChange();
        if (change === "unload") f.unload();
        save.onPress();
        await settle();
        assert.equal(f.calls.at(-1).entry, "midnightcord_image_close");
        assert.deepEqual(f.saves, []);
    }
    const disabled = fixture({ enabled: false });
    await disabled.start();
    assert.deepEqual(disabled.pages, []);
});

test("an account switch while decoding or encoding a crop discards the pending operation", async () => {
    for (const stage of ["decode", "encode"]) {
        const gate = Promise.withResolvers();
        const input = png({ width: 160, height: 160 });
        let hold = stage === "decode";
        const f = fixture({ choose: async () => input, delay: () => hold ? gate.promise : pause() });
        await f.start();
        if (stage === "encode") {
            hold = true;
            await f.press("Enregistrer le PNG");
        }
        f.switch("223456789012345678");
        gate.resolve();
        await settle();
        assert.ok(input.every(byte => byte === 0));
        assert.ok(f.pages.every(page => page.revoked));
        assert.deepEqual(f.saves, []);
        assert.deepEqual(f.calls, []);
        assert.deepEqual(f.notices, []);
    }
});
