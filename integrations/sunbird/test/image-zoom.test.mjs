/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerImageZoom } from "../image-zoom.mts";

const actor = "123456789012345678";
const otherActor = "123456789012345679";
const guildId = "223456789012345678";
const channelId = "323456789012345678";
const messageId = "423456789012345678";
const attachmentId = "523456789012345678";
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=";
const animated = "R0lGODlhAQABAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAAIBAABBAQAIfkEAQoAAQAsAAAAAAEAAQCBAAD/AAAAAAAAAAAACAQAAQQEADs=";
const library = { url: "https://fixtures.invalid/native/Midnightcord-Native-Image-Viewer-x64.dll", sha256: "a".repeat(64) };
const confirmation = "Ouvrir avec la loupe ImageZoom";

function attachment(overrides = {}, id = attachmentId) {
    return {
        id, filename: "image.png", width: 1, height: 1, size: Buffer.from(image, "base64").length, content_type: "image/png",
        url: `https://cdn.discordapp.com/attachments/${channelId}/${id}/image.png?ex=60a6de55&is=60a6dd55&hm=${"c".repeat(64)}`,
        ...overrides
    };
}

function message(attachments = [attachment()], overrides = {}) {
    return { id: messageId, guild_id: guildId, channel_id: channelId, type: 0, attachments, ...overrides };
}

function fixture({ enabled = true, overrides = {}, defaults = {} } = {}) {
    let active = { currentUserId: actor, guildId, channelId };
    let action, schema, onUnload, onAccountSwitch;
    const values = {}, storage = new Map(), events = new Map();
    const requests = [], downloads = [], calls = [], loads = [], notices = [], waits = [], choices = [];
    const control = {
        body: Uint8Array.from(Buffer.from(image, "base64")), choose: async () => 0,
        read: async () => ({ status: 200, ok: true, text: () => JSON.stringify(message()) }),
        load: async () => 47, poll: () => ({ status: "open" })
    };
    const host = {
        platform: "windows",
        discord: { async getForForeground(...args) { requests.push(args); return control.read(); } },
        async fetchBytes(...args) { downloads.push(args); return { status: 200, body: control.body }; },
        settings: { define(spec) {
            schema = spec;
            for (const [key, definition] of Object.entries(spec)) values[key] = definition.default;
            return values;
        } },
        storage,
        native: {
            async load(...args) { loads.push(args); return control.load(); },
            call(id, operation, input) {
                calls.push([id, operation, input]);
                return JSON.stringify(operation.endsWith("_open") ? { id: "19" }
                    : operation.endsWith("_poll") ? control.poll() : { revoked: true });
            }
        },
        ui: {
            currentPlace: () => active, addMessageAction(value) { action = value; return () => { action = undefined; }; },
            async choose(spec) { choices.push(spec); return control.choose(); },
            toast(text) { notices.push(text); }
        },
        sleep(ms) { return new Promise(resolve => waits.push({ ms, resolve })); },
        gateway: { messageUpdate: "update", messageDelete: "delete", messageDeleteBulk: "bulk" },
        on(event, handler) { events.set(event, handler); },
        onUnload(handler) { onUnload = handler; }, onAccountSwitch(handler) { onAccountSwitch = handler; },
        ...overrides
    };
    const module = registerImageZoom(host, library, { enabled, ...defaults });
    const context = (source = message()) => ({ ...active, messageId, message: source });
    return {
        module, values, control, events, context, requests, downloads, calls, loads, notices, choices, waits, storage,
        get schema() { return schema; },
        visible: (source = message()) => action?.visible(context(source)),
        press: (source = message()) => action?.onPress(context(source)),
        chooseImage(source = message()) {
            const selected = context(source);
            if (action?.visible(selected)) action.onPress(selected);
        },
        poll() { assert.equal(waits[0]?.ms, 250); waits.shift().resolve(); },
        changePlace(value) { active = { ...active, ...value }; },
        unload() { onUnload(); },
        switch(id) { active = { ...active, currentUserId: id }; onAccountSwitch(id); }
    };
}

test("is disabled by default, requires a revocable native host and opens exactly the chosen image", async () => {
    assert.equal(fixture({ overrides: { platform: "linux" } }).module, undefined);
    assert.equal(fixture({ overrides: { native: {} } }).module, undefined);
    const f = fixture({ enabled: false });
    assert.equal(f.schema.imageZoomEnabled.default, false);
    assert.equal(f.visible(), false);
    f.values.imageZoomEnabled = true;
    assert.equal(f.visible(), true);
    assert.deepEqual(f.loads, []);
    f.press();
    await setImmediate();
    assert.deepEqual(f.loads, [[library.url, library.sha256]]);
    assert.deepEqual(f.requests, Array(2).fill([actor, `/channels/${channelId}/messages/${messageId}`]));
    assert.deepEqual(f.downloads, [[attachment().url, { maxBytes: f.control.body.length }]]);
    assert.deepEqual(f.calls, [[47, "midnightcord_image_open", "IZ1 2 100 0.5 3\n" + image]]);
    assert.ok(f.control.body.every(byte => byte === 0));
    f.unload();
    assert.deepEqual(f.calls.at(-1), [47, "midnightcord_image_close", "19"]);
});

test("ignores hidden, malformed and oversized media and stale context-menu clicks", async () => {
    const f = fixture();
    for (const source of [
        message([attachment({ is_spoiler: true })]), message([attachment({ content_type: "image/gif" })]),
        message([attachment({ size: 4 * 1024 * 1024 + 1 })]), message([attachment({ width: 8192, height: 8192 })]),
        message([attachment({ url: "https://other.invalid/image.png" })]),
        message([attachment(), attachment()]), message([attachment()], { flags: 1 << 6 }),
        message([attachment()], { deleted: true })
    ]) assert.equal(f.visible(source), false);
    assert.equal(f.visible(), true);
    f.press(message([attachment({}, "523456789012345679")]));
    f.press();
    assert.deepEqual(f.loads, []);
    assert.deepEqual(f.requests, []);
});

test("checks selected source again after download and revokes an edited or deleted message", async () => {
    const f = fixture();
    const first = f.control.read;
    let reads = 0;
    f.control.read = () => ++reads === 1 ? first() : Promise.resolve({ status: 404, ok: false, text: () => "{}" });
    f.chooseImage();
    await setImmediate();
    assert.equal(f.downloads.length, 1);
    assert.deepEqual(f.calls, []);
    assert.ok(f.control.body.every(byte => byte === 0));
    f.control.body = Uint8Array.from(Buffer.from(image, "base64"));
    f.control.read = first;
    f.chooseImage();
    await setImmediate();
    f.events.get("delete")({ channel_id: channelId, id: messageId });
    assert.deepEqual(f.calls.at(-1), [47, "midnightcord_image_close", "19"]);
});

test("resized cached previews can be selected but only the freshly verified original is downloaded", async () => {
    const source = attachment();
    const url = source.url.replace("cdn.discordapp.com", "media.discordapp.net") + "&width=400&format=webp&quality=lossless";
    const cached = message([attachment({ url })]);
    const f = fixture();
    for (const invalid of [url + "&quality=high", url + "&source=bad", url.replace(channelId, "9"), url.replace("image.png", "other.png")])
        assert.equal(f.visible(message([attachment({ url: invalid })])), false);
    assert.equal(f.visible(message([attachment({ url, is_spoiler: true })])), false);
    assert.equal(f.visible(cached), true);
    assert.deepEqual(f.downloads, []);
    f.chooseImage(cached);
    await setImmediate();
    assert.deepEqual(f.downloads, [[source.url, { maxBytes: source.size }]]);
    assert.equal(f.calls[0][1], "midnightcord_image_open");
    f.unload();
    const stale = fixture();
    stale.control.read = async () => ({ status: 200, ok: true, text: () => JSON.stringify(cached) });
    stale.chooseImage(cached);
    await setImmediate();
    assert.deepEqual(stale.downloads, []);
    assert.deepEqual(stale.calls, []);
});

test("downloads the refreshed signed URL only when it still identifies the selected image", async () => {
    const f = fixture();
    const updated = attachment({ url: attachment().url.replace("60a6de55", "70a6de55") });
    f.control.read = async () => ({ status: 200, ok: true, text: () => JSON.stringify(message([updated])) });
    f.chooseImage();
    await setImmediate();
    assert.deepEqual(f.downloads, [[updated.url, { maxBytes: updated.size }]]);
    assert.equal(f.calls[0][1], "midnightcord_image_open");
    f.unload();
});

test("passes the verified animated GIF intact and refuses a forged GIF signature", async () => {
    const bytes = Buffer.from(animated, "base64");
    const gif = { ...attachment(), filename: "image.GIF", content_type: "image/gif",
        url: attachment().url.replace("image.png", "image.GIF"), size: bytes.length };
    const context = message([gif]);
    const f = fixture();
    f.control.read = async () => ({ status: 200, ok: true, text: () => JSON.stringify(context) });
    f.control.body = Uint8Array.from(bytes);
    f.control.body[0] = 0xff;
    f.chooseImage(context);
    await setImmediate();
    assert.deepEqual(f.calls, []);
    assert.ok(f.control.body.every(byte => byte === 0));
    f.control.body = Uint8Array.from(bytes);
    f.chooseImage(context);
    await setImmediate();
    assert.deepEqual(f.downloads, Array(2).fill([gif.url, { maxBytes: bytes.length }]));
    assert.deepEqual(f.calls, [[47, "midnightcord_image_open", "IZ1 2 100 0.5 3\n" + animated]]);
    assert.ok(f.control.body.every(byte => byte === 0));
    f.unload();
});

test("does not display an image when foreground changes during authorization or while the viewer is open", async () => {
    const f = fixture();
    const wait = Promise.withResolvers();
    f.control.load = () => wait.promise;
    f.chooseImage();
    f.switch(otherActor);
    wait.resolve(47);
    await setImmediate();
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.calls, []);
    f.chooseImage();
    await setImmediate();
    f.changePlace({ channelId: "323456789012345679" });
    f.poll();
    await setImmediate();
    assert.deepEqual(f.calls.at(-1), [47, "midnightcord_image_close", "19"]);
});

test("declares only the three bounded number settings writable and applies decimal updates on the next viewer open", async () => {
    const f = fixture({ defaults: { zoom: NaN, size: 1001, zoomSpeed: Infinity } });
    const descriptors = Object.entries(f.schema).filter(([, definition]) => definition.writable === true)
        .map(([key, { type, min, max, default: initial }]) => ({ key, type, min, max, initial }));
    assert.deepEqual(descriptors, [
        { key: "imageZoomFactor", type: "number", min: 1, max: 50, initial: 2 },
        { key: "imageZoomDiameter", type: "number", min: 50, max: 1000, initial: 100 },
        { key: "imageZoomSpeed", type: "number", min: 0.1, max: 5, initial: 0.5 }
    ]);

    f.chooseImage();
    await setImmediate();
    assert.deepEqual(f.calls, [[47, "midnightcord_image_open", "IZ1 2 100 0.5 3\n" + image]]);
    for (const [key, value] of Object.entries({ imageZoomFactor: 2.75, imageZoomDiameter: 165.5, imageZoomSpeed: 0.125 })) {
        f.values[key] = value;
        f.schema[key].onChange();
    }
    assert.deepEqual(f.calls.at(-1), [47, "midnightcord_image_close", "19"]);
    assert.equal(f.calls.length, 2, "changing a setting does not open an image");
    f.control.body = Uint8Array.from(Buffer.from(image, "base64"));
    f.chooseImage();
    await setImmediate();
    assert.deepEqual(f.calls.at(-1), [47, "midnightcord_image_open", "IZ1 2.75 165.5 0.125 3\n" + image]);
    f.unload();
});

test("retains the native lens on normal close for the same account and honors Classic decimal settings", async () => {
    const f = fixture({ defaults: { zoom: 4.25, size: 200.5, zoomSpeed: 1.75, square: true, invertScroll: false, nearestNeighbour: true } });
    f.chooseImage();
    await setImmediate();
    assert.equal(f.calls[0][2], "IZ1 4.25 200.5 1.75 14\n" + image);
    f.control.poll = () => ({ status: "closed", zoom: 8, diameter: 300 });
    f.poll();
    await setImmediate();
    assert.deepEqual(f.storage.get("midnightcord.image-zoom.v1:" + actor), {
        base: { zoom: 4.25, diameter: 200.5 }, last: { zoom: 8, diameter: 300 }
    });
    f.control.body = Uint8Array.from(Buffer.from(image, "base64"));
    f.chooseImage();
    await setImmediate();
    assert.equal(f.calls.at(-1)[2], "IZ1 8 300 1.75 14\n" + image);
    f.unload();
    f.control.poll = () => ({ status: "closed", zoom: 25, diameter: 600 });
    f.poll();
    await setImmediate();
    assert.equal(f.storage.get("midnightcord.image-zoom.v1:" + actor).last.zoom, 8);
});

test("uses a native picker for several eligible attachments and cancellation incurs no fetch", async () => {
    const f = fixture();
    const alternative = attachment({}, "523456789012345679");
    const multi = message([attachment(), alternative]);
    f.control.read = async () => ({ status: 200, ok: true, text: () => JSON.stringify(multi) });
    f.control.choose = async () => 2;
    f.chooseImage(multi);
    await setImmediate();
    assert.deepEqual(f.choices[0].options, ["1. image.png · 1 × 1", "2. image.png · 1 × 1", "Annuler"]);
    assert.deepEqual(f.loads, []);
    f.control.choose = async () => 1;
    f.chooseImage(multi);
    await setImmediate();
    assert.deepEqual(f.downloads, [[alternative.url, { maxBytes: alternative.size }]]);
    assert.equal(f.calls[0][1], "midnightcord_image_open");
});
