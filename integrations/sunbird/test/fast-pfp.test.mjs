/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerFastPfp } from "../fast-pfp.mts";

const account = "100000000000000001";
const otherAccount = "100000000000000002";
const guild = "200000000000000001";
const channel = "300000000000000001";
const otherChannel = "300000000000000002";
const messageId = "400000000000000001";
const imageId = "500000000000000001";
const secondId = "500000000000000002";
const signed = "?ex=60a6de55&is=60a6dd55&hm=" + "d".repeat(64);
const path = `/channels/${channel}/messages/${messageId}`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNS0AAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==", "base64");
const animatedGif = Buffer.from("R0lGODlhAQABAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAAIBAABBAQAIfkEAQoAAQAsAAAAAAEAAQCBAAD/AAAAAAAAAAAACAQAAQQEADs=", "base64");
const avatarHash = "a".repeat(32);
const response = (body, status = 200) => ({ status, ok: status === 200, text: () => JSON.stringify(body) });

function file(overrides = {}, id = imageId, filename = "photo.png", host = "cdn.discordapp.com") {
    return {
        id, filename, content_type: "image/png", url: `https://${host}/attachments/${channel}/${id}/${filename}${signed}`,
        size: png.length, width: 1, height: 1, ...overrides
    };
}

function gifAttachment(overrides = {}) {
    return file({ content_type: "image/gif", size: animatedGif.length, ...overrides }, imageId, "animation.GIF");
}

function message(attachments = [file()], overrides = {}) {
    return { id: messageId, channel_id: channel, guild_id: guild, attachments, ...overrides };
}

function later() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function fixture({ enabled = true, capabilities = {}, canPatch } = {}) {
    const values = { fastPfpEnabled: enabled };
    const requests = [], downloads = [], writes = [], views = [], notices = [];
    const controls = {
        choose: () => 0,
        read: () => response(message()),
        write: () => response({ id: account, avatar: avatarHash, banner: avatarHash }),
        download: () => ({ status: 200, body: Uint8Array.from(png) })
    };
    let place = { currentUserId: account, channelId: channel, guildId: guild };
    let action, schema, switchAccount, unload, removed;
    const host = {
        discord: {
            getForForeground(owner, path) { requests.push([owner, path]); return Promise.resolve(controls.read()); },
            ...(canPatch && { canPatchForForeground: canPatch }),
            patchForForeground(owner, path, body) { writes.push([owner, path, body]); return Promise.resolve(controls.write()); }
        },
        fetchBytes(url, options) { downloads.push([url, options]); return Promise.resolve(controls.download()); },
        settings: { define(spec) { schema = spec; return values; } },
        ui: {
            currentPlace: () => place,
            addMessageAction(spec) { action = spec; return () => { removed = true; }; },
            choose(view) { views.push(view); return Promise.resolve(controls.choose(view)); },
            toast(text) { notices.push(text); }
        },
        onAccountSwitch(fn) { switchAccount = fn; },
        onUnload(fn) { unload = fn; },
        ...capabilities
    };
    registerFastPfp(host);
    function context(cached = message()) { return { ...place, messageId, message: cached }; }
    function press(cached = message()) {
        const selected = context(cached);
        if (action?.visible(selected)) action.onPress(selected);
    }
    return { controls, requests, downloads, writes, views, notices, context, press,
        get action() { return action; }, get schema() { return schema; }, get removed() { return removed; },
        setEnabled(value) { values.fastPfpEnabled = value; schema.fastPfpEnabled.onChange(); },
        move(change) { place = { ...place, ...change }; },
        switch(next) { place = { ...place, currentUserId: next }; switchAccount(next); },
        unload() { unload(); }
    };
}

test("blocks unsupported profile writes and revokes an open confirmation when the SDK route is disabled", async () => {
    const unsupported = fixture({ canPatch: () => false });
    assert.equal(unsupported.action, undefined);

    let allowed = true;
    const f = fixture({ canPatch: route => allowed && route === "/users/@me" });
    const confirm = later();
    f.controls.choose = () => confirm.promise;
    f.press();
    assert.equal(f.views.length, 1);
    allowed = false;
    confirm.resolve(0);
    await setImmediate();
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.writes, []);
});

test("publishes a single validated PNG on the exact active profile after native confirmation", async () => {
    const f = fixture();
    const confirm = later();
    f.controls.choose = () => confirm.promise;
    const buffer = Uint8Array.from(png);
    f.controls.download = () => ({ status: 200, body: buffer });
    f.press();
    assert.match(f.views[0].message, /photo.png.*profil Discord global/);
    assert.equal(f.views[0].options[0].danger, true);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.downloads, []);
    assert.deepEqual(f.writes, []);
    confirm.resolve(0);
    await setImmediate();
    assert.deepEqual(f.requests, [[account, path], [account, path]]);
    assert.deepEqual(f.downloads, [[file().url, { maxBytes: png.length }]]);
    assert.deepEqual(f.writes, [[account, "/users/@me", { avatar: "data:image/png;base64," + png.toString("base64") }]]);
    assert.ok(buffer.every(byte => byte === 0));
    assert.deepEqual(f.notices, ["Avatar mis à jour."]);
});

test("uses only the explicitly selected image and banner field, keeping its media host and signed URL", async () => {
    const f = fixture();
    const second = file({ url: file({}, secondId, "second.png", "media.discordapp.net").url + "&" }, secondId, "second.png");
    const selected = message([file(), second]);
    f.controls.read = () => response(selected);
    f.controls.choose = () => 1;
    f.press(selected);
    await setImmediate();
    assert.deepEqual(f.views[0].options, ["1. photo.png", "2. second.png"]);
    assert.deepEqual(f.downloads, [[second.url, { maxBytes: png.length }]]);
    assert.deepEqual(f.writes, [[account, "/users/@me", { banner: "data:image/png;base64," + png.toString("base64") }]]);
    assert.equal(f.notices[0], "Bannière mise à jour.");
});

test("requires the native foreground capabilities and excludes spoofed, private and oversized attachments", async () => {
    const unsupported = fixture({ capabilities: { fetchBytes: null } });
    assert.equal(unsupported.action, undefined);
    const f = fixture({ enabled: false });
    assert.equal(f.schema.fastPfpEnabled.default, false);
    f.press();
    f.setEnabled(true);
    for (const bad of [
        file({ url: "https://outside.invalid/a.png" }), file({ url: file().url + "&width=512" }),
        file({ url: file().url.replace(`/attachments/${channel}`, `/attachments/${otherChannel}`) }),
        file({ is_spoiler: true }), file({ ephemeral: true }), file({ flags: 4, size: 195_000 }),
        file({ size: 1_000_000 }), file({ width: 8192 }), file({ content_type: "text/plain" }),
        file({ filename: "SPOILER_photo.png" }), file({}, imageId, "photo.gif"), gifAttachment({ size: 190 * 1024 + 1 })
    ]) f.press(message([bad]));
    f.press(message([file(), file()]));
    f.press(message([file()], { flags: 1 << 6 }));
    f.press(message([file()], { redacted: true }));
    f.press(message([file()], { channel_id: otherChannel }));
    assert.equal(f.action.visible({ ...f.context(), currentUserId: null }), false);
    assert.equal(f.action.visible({ ...f.context(), currentUserId: otherAccount }), false);
    assert.deepEqual(f.views, []);
    assert.deepEqual(f.requests, []);
});

test("rejects deleted or changed message sources before download and before account mutation", async () => {
    const f = fixture();
    f.controls.read = () => response({}, 404);
    f.press();
    await setImmediate();
    assert.deepEqual(f.downloads, []);
    assert.deepEqual(f.writes, []);
    assert.match(f.notices[0], /n’est plus disponible/);
    const g = fixture();
    g.controls.read = () => g.requests.length === 1 ? response(message())
        : response(message([file({ url: file().url.replace("60a6de55", "60a6de56") })]));
    g.press();
    await setImmediate();
    assert.equal(g.downloads.length, 1);
    assert.deepEqual(g.writes, []);
    assert.match(g.notices[0], /n’est plus disponible/);
});

test("never submits bytes that do not match the confirmed source format, length or dimensions", async () => {
    for (const alter of [
        bytes => { bytes[0] = 0; return bytes; },
        bytes => { bytes[19] = 2; return bytes; },
        bytes => bytes.subarray(0, -1),
        bytes => Uint8Array.from([...bytes, 0x41])
    ]) {
        const f = fixture();
        const body = alter(Uint8Array.from(png));
        f.controls.download = () => ({ status: 200, body });
        f.press();
        await setImmediate();
        assert.deepEqual(f.writes, []);
        assert.match(f.notices[0], /Impossible de vérifier l’image/);
        assert.ok(body.every(byte => byte === 0));
    }
});

test("cancellation, switching, unloading and channel changes revoke old actions or pending downloads", async () => {
    const cancelled = fixture();
    cancelled.controls.choose = () => 2;
    cancelled.press();
    await setImmediate();
    assert.deepEqual(cancelled.requests, []);
    for (const move of [f => f.switch(otherAccount), f => f.move({ channelId: otherChannel }), f => f.unload(), f => f.setEnabled(false)]) {
        const f = fixture();
        const download = later();
        const body = Uint8Array.from(png);
        f.controls.download = () => download.promise;
        f.press();
        await setImmediate();
        assert.equal(f.downloads.length, 1);
        move(f);
        download.resolve({ status: 200, body });
        await setImmediate();
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.notices, []);
        assert.ok(body.every(byte => byte === 0));
    }
    const stale = fixture();
    const old = stale.context();
    assert.equal(stale.action.visible(old), true);
    stale.switch(otherAccount);
    stale.switch(account);
    stale.action.onPress(old);
    assert.deepEqual(stale.views, []);
});

test("requires the profile write result to confirm this account and image without retrying", async () => {
    for (const result of [response({ id: otherAccount, avatar: avatarHash }), response({ id: account, avatar: null }), response({}, 403)]) {
        const f = fixture();
        f.controls.write = () => result;
        f.press();
        await setImmediate();
        assert.equal(f.writes.length, 1);
        assert.match(f.notices[0], /n’a pas confirmé/);
    }
});

test("uploads a real static JPEG to the chosen field", async () => {
    const f = fixture();
    const jpegAttachment = file({ size: jpeg.length, content_type: "image/jpeg" }, imageId, "photo.jpg");
    const cached = message([jpegAttachment]);
    f.controls.read = () => response(cached);
    f.controls.download = () => ({ status: 200, body: Uint8Array.from(jpeg) });
    f.press(cached);
    await setImmediate();
    assert.deepEqual(f.writes, [[account, "/users/@me", { avatar: "data:image/jpeg;base64," + jpeg.toString("base64") }]]);
});

test("publishes a validated two-frame GIF at the upload bound after confirming the selected field", async () => {
    const f = fixture();
    const size = 190 * 1024;
    const comment = Buffer.alloc(size - animatedGif.length);
    comment.set([0x21, 0xfe]);
    for (let offset = 2; offset < comment.length - 1;) {
        const block = Math.min(255, comment.length - offset - 2);
        comment[offset] = block;
        comment.fill(0x41, offset + 1, offset + 1 + block);
        offset += 1 + block;
    }
    const gif = Buffer.concat([animatedGif.subarray(0, -1), comment, animatedGif.subarray(-1)]);
    assert.equal(gif.length, size);

    const attachment = gifAttachment({ size });
    const cached = message([attachment]);
    const confirm = later();
    const body = Uint8Array.from(gif);
    f.controls.choose = () => confirm.promise;
    f.controls.read = () => response(cached);
    f.controls.download = () => ({ status: 200, body });
    f.controls.write = () => response({ id: account, banner: "a_" + avatarHash });
    f.press(cached);
    assert.equal(f.views[0].options[1].danger, true);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.downloads, []);
    assert.deepEqual(f.writes, []);

    confirm.resolve(1);
    await setImmediate();
    const payload = { banner: "data:image/gif;base64," + gif.toString("base64") };
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 256 * 1024);
    assert.deepEqual(f.requests, [[account, path], [account, path]]);
    assert.deepEqual(f.downloads, [[attachment.url, { maxBytes: size }]]);
    assert.deepEqual(f.writes, [[account, "/users/@me", payload]]);
    assert.deepEqual(f.notices, ["Bannière mise à jour."]);
    assert.ok(body.every(byte => byte === 0));
});

test("refuses GIFs with an invalid frame, trailer, signature or selected dimensions", async () => {
    for (const [alter, fields] of [
        [bytes => { bytes[bytes.indexOf(0x2c) + 5] = 2; }, {}],
        [bytes => { bytes[bytes.length - 1] = 0; }, {}],
        [bytes => { bytes[0] = 0x89; }, {}],
        [() => { }, { width: 2 }]
    ]) {
        const f = fixture();
        const body = Uint8Array.from(animatedGif);
        const cached = message([gifAttachment(fields)]);
        alter(body);
        f.controls.read = () => response(cached);
        f.controls.download = () => ({ status: 200, body });
        f.press(cached);
        await setImmediate();
        assert.deepEqual(f.requests, [[account, path]]);
        assert.deepEqual(f.writes, []);
        assert.match(f.notices[0], /Impossible de vérifier l’image/);
        assert.ok(body.every(byte => byte === 0));
    }
});

test("an invalidated confirmation cannot clear the write lock for a newer profile update", async () => {
    const f = fixture();
    const old = later();
    const write = later();
    f.controls.choose = () => f.views.length === 1 ? old.promise : 0;
    f.controls.write = () => write.promise;
    f.press();
    await setImmediate();
    f.setEnabled(false);
    f.setEnabled(true);
    f.press();
    await setImmediate();
    assert.equal(f.writes.length, 1);
    old.resolve(0);
    await setImmediate();
    f.setEnabled(false);
    f.setEnabled(true);
    f.press();
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.equal(f.views.length, 2);
    write.resolve(response({ id: account, avatar: avatarHash }));
    await setImmediate();
    assert.deepEqual(f.notices, []);
});
