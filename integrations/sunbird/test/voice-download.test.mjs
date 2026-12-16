/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { logCacheKey } from "../message-log-cache-scope.mts";
import { registerVoiceDownload } from "../voice-download.mts";

const messageId = "1290070000000000001";
const channelId = "1290070000000000002";
const attachmentId = "1290070000000000003";
const accountId = "1290070000000000004";
const nextAccountId = "1290070000000000005";
const filename = "voice-message.ogg";
const cdnUrl = `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/${filename}`;
const syntheticQuery = `is=1aa23&hm=${"c".repeat(64)}&ex=1bb23`;

function context(attachment = {}, message = {}) {
    return {
        messageId,
        currentUserId: accountId,
        channelId,
        message: {
            id: messageId,
            channel_id: channelId,
            flags: 1 << 13,
            attachments: [{ id: attachmentId, filename, url: `${cdnUrl}?${syntheticQuery}`, content_type: "audio/ogg", ...attachment }],
            ...message
        }
    };
}

function fixture({ enabled, failed = false, native, t } = {}) {
    const settings = { voiceDownloadEnabled: false };
    const place = { currentUserId: accountId, channelId };
    const opened = [];
    const toasts = [];
    const cache = native && native.cache !== false ? new DatabaseSync(":memory:") : undefined;
    if (cache) {
        cache.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages (k TEXT PRIMARY KEY, v BLOB)");
        t.after(() => cache.close());
    }
    let action;
    let save;
    let changed;
    let unload;
    let accountSwitch;
    let removalCount = 0;
    const module = registerVoiceDownload({
        fetchBytes: native?.fetchBytes,
        ...(cache && { stores: {
            async sql(query, ...args) {
                return cache.prepare(query).all(Object.fromEntries(args.map((value, index) => [String(index + 1), value])));
            }
        } }),
        settings: {
            define(schema) {
                assert.equal(schema.voiceDownloadEnabled.type, "switch");
                settings.voiceDownloadEnabled = schema.voiceDownloadEnabled.default;
                changed = schema.voiceDownloadEnabled.onChange;
                return settings;
            }
        },
        ui: {
            addMessageAction(registered) {
                if (registered.label === "Enregistrer le message vocal") save = registered;
                else action = registered;
                return () => { removalCount++; };
            },
            ...(native && { currentPlace: () => ({ ...place }), offerFileDownload: native.offerFileDownload }),
            openUrl(url) {
                if (failed) throw new Error("internal failed navigation");
                opened.push(url);
            },
            toast(value) { toasts.push(value); }
        },
        onUnload(cleanup) { unload = cleanup; },
        onAccountSwitch(callback) { accountSwitch = callback; }
    }, { enabled });
    return {
        module, settings, action, save, place, accountSwitch, unload, opened, toasts,
        setEnabled(value) { settings.voiceDownloadEnabled = value; changed(); },
        store(row, owner = accountId) {
            cache.prepare("INSERT OR REPLACE INTO meta VALUES ('me', ?)").run(Buffer.from(JSON.stringify({ id: owner })));
            cache.prepare("INSERT OR REPLACE INTO messages VALUES (?, ?)").run(
                logCacheKey(row.channelId, row.messageId), Buffer.from(JSON.stringify(row.message))
            );
        },
        get removalCount() { return removalCount; }
    };
}

test("opens only explicitly selected voice files and preserves their CDN query", () => {
    assert.equal(registerVoiceDownload({ ui: {} }), undefined);
    const tool = fixture();
    assert.equal(tool.module.title, "Téléchargement des vocaux");
    assert.equal(tool.action.visible(context()), false);
    tool.action.onPress(context());
    tool.settings.voiceDownloadEnabled = true;
    assert.equal(tool.action.visible(context()), true);
    assert.deepEqual(tool.opened, []);
    tool.action.onPress(context());
    tool.action.onPress(context({ url: cdnUrl, content_type: undefined }));
    assert.deepEqual(tool.opened, [`${cdnUrl}?${syntheticQuery}`, cdnUrl]);
});

test("rejects foreign, inconsistent, ephemeral, and nonvoice attachments", () => {
    const tool = fixture({ enabled: true });
    const rejected = [
        context({}, { flags: 0 }),
        context({}, { flags: (1 << 13) | (1 << 6) }),
        context({}, { attachments: [] }),
        context({}, { attachments: [context().message.attachments[0], context().message.attachments[0]] }),
        context({}, { channel_id: nextAccountId }),
        context({ id: nextAccountId }),
        context({ ephemeral: true }),
        context({ content_type: "text/html" }),
        context({ filename: "other.ogg" }),
        context({ filename: "voice-message.html", url: cdnUrl.replace(/\.ogg$/, ".html") }),
        context({ url: cdnUrl.replace("https:", "http:") }),
        context({ url: cdnUrl.replace("discordapp.com", "discordapp.com.host.example") }),
        context({ url: cdnUrl.replace("discordapp.com", "discordapp.com@host.example") }),
        context({ url: cdnUrl.replace("/attachments/", "/attachments/%2f") }),
        context({ url: cdnUrl + "#fragment" }),
        context({ url: cdnUrl + "\n" }),
        context({ url: `${cdnUrl}?${syntheticQuery}&ex=1` }),
        context({ url: cdnUrl + "?go=https://host.example" }),
        { ...context(), messageId: nextAccountId },
        { ...context(), currentUserId: null }
    ];
    for (const candidate of rejected) {
        assert.equal(tool.action.visible(candidate), false);
        tool.action.onPress(candidate);
    }
    assert.deepEqual(tool.opened, []);
});

test("rechecks the selected account and hides browser errors behind a stable local message", () => {
    const tool = fixture({ enabled: true, failed: true });
    assert.equal(tool.action.visible(context()), true);
    tool.accountSwitch(nextAccountId);
    tool.action.onPress(context());
    assert.deepEqual(tool.toasts, []);
    tool.action.onPress({ ...context(), currentUserId: nextAccountId });
    assert.deepEqual(tool.toasts, ["Impossible d’ouvrir le message vocal dans le navigateur."]);
    tool.unload();
    assert.equal(tool.removalCount, 1);
    assert.equal(tool.action.visible({ ...context(), currentUserId: nextAccountId }), false);
});

function oggPage() {
    // Identification packet of an Opus stream.
    const packet = Uint8Array.of(0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0);
    const page = new Uint8Array(28 + packet.length);
    page.set([0x4f, 0x67, 0x67, 0x53, 0, 0x02]);
    page[26] = 1;
    page[27] = packet.length;
    page.set(packet, 28);
    return page;
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("downloads the exact voice attachment with the native picker and erases the bytes after it settles", async t => {
    const data = oggPage();
    const expected = data.slice();
    const downloads = [];
    const requests = [];
    const tool = fixture({
        enabled: true, t,
        native: {
            async fetchBytes(address, options) {
                requests.push({ address, options });
                return { status: 200, body: data };
            },
            async offerFileDownload(file) {
                downloads.push(file);
                assert.deepEqual(file.data, expected);
                return "saved";
            }
        }
    });
    const row = context({ size: data.length });
    tool.store(row);
    assert.equal(tool.save.visible(row), true);
    assert.deepEqual(requests, []);
    tool.save.onPress(row);
    tool.save.onPress(row);
    await flush();
    assert.deepEqual(requests, [{ address: row.message.attachments[0].url, options: { maxBytes: expected.length } }]);
    assert.deepEqual(downloads.map(file => file.filename), [filename]);
    assert.ok(data.every(byte => byte === 0));
    assert.deepEqual(tool.toasts, ["Message vocal enregistré."]);
    assert.deepEqual(tool.opened, []);
    tool.unload();
    assert.equal(tool.removalCount, 2);
});

test("displays no native save for restricted or unbounded attachments and keeps other formats in the browser path", t => {
    const tool = fixture({
        enabled: true, t,
        native: {
            fetchBytes() { assert.fail("unexpected request"); },
            offerFileDownload() { assert.fail("unexpected save"); }
        }
    });
    const size = oggPage().length;
    const rejected = [
        context(),
        context({ size: 8 * 1024 * 1024 + 1 }),
        context({ size, is_spoiler: true }),
        context({ size, flags: 1 << 3 }),
        context({ size }, { flags: (1 << 13) | (1 << 15) }),
        { ...context({ size }), channelId: nextAccountId },
        { ...context({ size }), currentUserId: nextAccountId },
        context({ size, filename: "voice.mp3", url: cdnUrl.replace(/voice-message.ogg$/, "voice.mp3"), content_type: "audio/mpeg" })
    ];
    for (const row of rejected) {
        assert.equal(tool.save.visible(row), false);
        tool.save.onPress(row);
    }
    assert.equal(tool.action.visible(rejected.at(-1)), true);
});

test("never offers a stale or malformed voice download and clears returned bytes", async t => {
    for (const change of ["account", "channel", "setting", "attachment", "deleted-in-cache", "unload", "status", "page", "size"]) {
        await t.test(change, async subtest => {
            const response = Promise.withResolvers();
            const data = oggPage();
            const row = context({ size: data.length });
            let fetched = 0;
            let offered = false;
            const tool = fixture({
                enabled: true, t: subtest,
                native: {
                    fetchBytes() { fetched++; return response.promise; },
                    offerFileDownload() { offered = true; return Promise.resolve("saved"); }
                }
            });
            tool.store(row);
            tool.save.onPress(row);
            await flush();
            assert.equal(fetched, 1);
            if (change === "account") {
                tool.accountSwitch(nextAccountId);
                tool.place.currentUserId = nextAccountId;
            } else if (change === "channel") tool.place.channelId = nextAccountId;
            else if (change === "setting") { tool.setEnabled(false); tool.setEnabled(true); }
            else if (change === "attachment") row.message.attachments[0].url = cdnUrl;
            else if (change === "deleted-in-cache") tool.store(context({ size: data.length }, { deleted: true }));
            else if (change === "unload") tool.unload();
            else if (change === "page") data[27] = 255;
            const body = change === "size" ? data.subarray(0, -1) : data;
            response.resolve({ status: change === "status" ? 302 : 200, body });
            await flush();
            assert.equal(offered, false);
            assert.ok(body.every(byte => byte === 0));
            assert.equal(tool.toasts.length, ["deleted-in-cache", "status", "page", "size"].includes(change) ? 1 : 0);
        });
    }
});

test("discards a save result if the account changes while the system picker is open", async t => {
    const data = oggPage();
    const completion = Promise.withResolvers();
    let picked = false;
    const tool = fixture({
        enabled: true, t,
        native: {
            async fetchBytes() { return { status: 200, body: data }; },
            offerFileDownload(file) {
                picked = true;
                assert.deepEqual(file.data, oggPage());
                return completion.promise;
            }
        }
    });
    const row = context({ size: data.length });
    tool.store(row);
    tool.save.onPress(row);
    await flush();
    assert.equal(picked, true);
    tool.accountSwitch(nextAccountId);
    tool.place.currentUserId = nextAccountId;
    completion.resolve("cancelled");
    await flush();
    assert.ok(data.every(byte => byte === 0));
    assert.deepEqual(tool.toasts, []);
    assert.deepEqual(tool.opened, []);
});

test("requires the same account and unchanged cache metadata before fetching", async t => {
    const tool = fixture({
        enabled: true, t,
        native: {
            fetchBytes() { assert.fail("unexpected fetch"); },
            offerFileDownload() { assert.fail("unexpected save"); }
        }
    });
    const size = oggPage().length;
    const row = context({ size });
    tool.save.onPress(row);
    await flush();
    assert.match(tool.toasts.at(-1), /cache actif/u);
    tool.store(row, nextAccountId);
    tool.save.onPress(row);
    await flush();
    assert.match(tool.toasts.at(-1), /cache actif/u);
    tool.store(context({ size, url: cdnUrl }));
    tool.save.onPress(row);
    await flush();
    assert.equal(tool.toasts.length, 3);
    assert.match(tool.toasts.at(-1), /cache actif/u);
});

test("retains explicit browser opening on a host without cache verification", () => {
    const tool = fixture({
        enabled: true,
        native: { cache: false, fetchBytes() { assert.fail("unexpected fetch"); }, offerFileDownload() { assert.fail("unexpected save"); } }
    });
    const row = context();
    assert.equal(tool.save, undefined);
    tool.action.onPress(row);
    assert.deepEqual(tool.opened, [row.message.attachments[0].url]);
});
