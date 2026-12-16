/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerSaveVideos } from "../save-videos.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const channel = "323456789012345679";
const messageId = "423456789012345679";
const firstId = "523456789012345679";
const secondId = "623456789012345679";
const otherChannel = "723456789012345679";
const sourceMessage = "823456789012345679";
const prefix = `https://cdn.discordapp.com/attachments/${channel}/`;
const signature = `?ex=ab&is=cd&hm=${"e".repeat(64)}`;
const mp4 = Uint8Array.of(0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0);
const webm = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d);
const first = { id: firstId, filename: "clip.mp4", url: `${prefix}${firstId}/clip.mp4${signature}`, content_type: "video/mp4", size: mp4.length };
const second = { id: secondId, filename: "autre.webm", url: `${prefix}${secondId}/autre.webm`, content_type: "video/webm", size: webm.length };
const chosenMessage = { id: messageId, channel_id: channel, flags: 0, attachments: [first, second], content: "unread private body" };
const messageKey = `${channel.padStart(20, "0")}:${messageId.padStart(20, "0")}`;
const forwardedFile = { ...first, url: first.url.replace(channel, otherChannel) };
const forwardReference = { type: 1, channel_id: otherChannel, message_id: sourceMessage };

function forwardedMessage(attachment = forwardedFile, snapshotFields = {}) {
    return {
        ...chosenMessage, attachments: [], message_reference: { ...forwardReference },
        message_snapshots: [{ message: { flags: 0, attachments: [attachment], ...snapshotFields } }]
    };
}

function fixture(t, { enabled = true, nativeSave = true, bounded = true, onChoose, onFetch, saveResult = "saved" } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB);");
    const put = (table, key, value) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(key, Buffer.from(JSON.stringify(value)));
    const place = { currentUserId: account, channelId: channel };
    put("meta", "me", { id: account });
    put("messages", messageKey, chosenMessage);
    const sheets = [], requests = [], writes = [], toasts = [], reads = [];
    let action, switchAccount, unload, removeCount = 0;
    const context = { currentUserId: account, channelId: channel, messageId, message: structuredClone(chosenMessage) };
    const module = registerSaveVideos({
        settings: { define(schema) { return { saveVideosEnabled: schema.saveVideosEnabled.default }; } },
        stores: { async sql(query, ...args) {
            const binds = Object.fromEntries(args.map((value, index) => [`?${index + 1}`, value]));
            assert.doesNotMatch(query, /\$\.content(?!_type)/, "no cached message body access");
            reads.push({ args, plan: db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(binds).map(row => row.detail) });
            return db.prepare(query).all(binds);
        } },
        ...(bounded && { async fetchBytes(address, limits) {
            requests.push({ address, limits });
            return onFetch?.(controls) ?? { status: 200, body: (address === first.url ? mp4 : webm).slice() };
        } }),
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(candidate) { action = candidate; return () => { removeCount++; }; },
            async choose(sheet) { sheets.push(sheet); return onChoose?.(controls) ?? 0; },
            ...(nativeSave && { async offerFileDownload(file) {
                writes.push({ filename: file.filename, bytes: file.data.slice(), offeredBytes: file.data });
                return saveResult;
            } }),
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    const controls = {
        place, switchAccount, unload,
        setCacheAccount(id) { put("meta", "me", { id }); },
        setCachedMessage(value) { put("messages", messageKey, value); }
    };
    async function run(value = context) { action.onPress(value); await setImmediate(); }
    return { module, action, context, controls, run, sheets, requests, writes, reads, toasts, removed: () => removeCount };
}

test("the user chooses one cached original MP4 or WebM, with exact URL and request byte cap", async t => {
    for (const [index, attachment, bytes] of [[0, first, mp4], [1, second, webm]]) await t.test(attachment.filename, async sub => {
        const f = fixture(sub, { onChoose: () => index });
        assert.equal(f.action.visible(f.context), true);
        assert.deepEqual(f.requests, []);
        await f.run();
        assert.deepEqual(f.requests, [{ address: attachment.url, limits: { maxBytes: attachment.size } }]);
        assert.deepEqual(f.writes.map(({ filename, bytes }) => ({ filename, bytes })), [{ filename: attachment.filename, bytes }]);
        assert.ok(f.writes[0].offeredBytes.every(byte => byte === 0));
        assert.deepEqual(f.sheets[0].options, ["clip.mp4 · 1 Kio", "autre.webm · 1 Kio", "Annuler"]);
        assert.doesNotMatch(f.sheets[0].options.join(" "), /https|hm=|unread private body/);
        assert.ok(f.reads.every(({ args }) => JSON.stringify(args) === JSON.stringify([account, messageKey, messageId, channel, attachment.id])));
        assert.match(f.reads[0].plan.join("\n"), /SEARCH messages USING INDEX.*\(k=\?\)/);
        assert.equal(f.reads.length, 2);
        assert.deepEqual(f.toasts, ["Vidéo enregistrée."]);
    });
});

test("saves a selected snapshot from the receiving message without reading the source channel", async t => {
    const f = fixture(t, { onChoose: () => 1, onFetch: () => ({ status: 200, body: mp4.slice() }) });
    const message = { ...forwardedMessage(), attachments: [second] };
    const context = { ...f.context, message };
    f.controls.setCachedMessage(message);
    assert.equal(f.action.visible(context), true);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
    await f.run(context);
    assert.deepEqual(f.sheets[0].options, ["autre.webm · 1 Kio", "clip.mp4 · 1 Kio · Transférée", "Annuler"]);
    assert.deepEqual(f.requests, [{ address: forwardedFile.url, limits: { maxBytes: forwardedFile.size } }]);
    assert.deepEqual(f.writes.map(({ filename, bytes }) => ({ filename, bytes })), [{ filename: forwardedFile.filename, bytes: mp4 }]);
    assert.ok(f.writes[0].offeredBytes.every(byte => byte === 0));
    assert.equal(f.reads.length, 2);
    for (const { args, plan } of f.reads) {
        assert.deepEqual(args, [account, messageKey, messageId, channel, forwardedFile.id, otherChannel, sourceMessage]);
        assert.equal(plan.filter(detail => detail.includes("messages")).length, 1);
        assert.match(plan.join("\n"), /SEARCH messages USING INDEX.*\(k=\?\)/);
    }
});

test("ignores an ambiguous, unsupported, or unsigned forwarded attachment", async t => {
    const f = fixture(t);
    const ordinary = forwardedMessage();
    const contextVariants = [
        { ...ordinary, message_reference: { ...forwardReference, type: 0 } },
        { ...ordinary, message_reference: { ...forwardReference, channel_id: channel } },
        { ...ordinary, message_reference: { ...forwardReference, message_id: undefined } },
        { ...ordinary, message_reference: { ...forwardReference, message_id: messageId } },
        { ...ordinary, message_snapshots: [...ordinary.message_snapshots, ...ordinary.message_snapshots] },
        forwardedMessage(forwardedFile, { flags: 64 }),
        forwardedMessage(forwardedFile, { flags: undefined }),
        forwardedMessage(forwardedFile, { attachments: [forwardedFile, forwardedFile] }),
        forwardedMessage({ ...forwardedFile, is_spoiler: true }),
        forwardedMessage({ ...forwardedFile, url: forwardedFile.url.split("?", 1)[0] }),
        forwardedMessage({ ...forwardedFile, url: forwardedFile.url + "&width=320" }),
        forwardedMessage({ ...forwardedFile, url: forwardedFile.url.replace("cdn.discordapp.com", "example.invalid") })
    ];
    for (const message of contextVariants) {
        const context = { ...f.context, message };
        assert.equal(f.action.visible(context), false);
        await f.run(context);
    }
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
});

test("rechecks the exact stored reference and snapshot and clears a download cancelled by a cache change", async t => {
    const original = forwardedMessage();
    for (const [title, changed] of [
        ["snapshot removed", { ...original, message_snapshots: [] }],
        ["source reference changed", { ...original, message_reference: { ...forwardReference, message_id: firstId } }],
        ["snapshot hidden", forwardedMessage(forwardedFile, { flags: 1 << 15 })],
        ["snapshot redacted", forwardedMessage(forwardedFile, { redacted: true })],
        ["snapshot attachment replaced", forwardedMessage({ ...forwardedFile, url: forwardedFile.url.replace("ex=ab", "ex=bc") })]
    ]) await t.test(title, async sub => {
        const before = fixture(sub);
        before.controls.setCachedMessage(changed);
        await before.run({ ...before.context, message: original });
        assert.equal(before.reads.length, 1);
        assert.deepEqual(before.requests, []);
        assert.deepEqual(before.writes, []);

        const bytes = mp4.slice();
        const after = fixture(sub, { onFetch(controls) {
            controls.setCachedMessage(changed);
            return { status: 200, body: bytes };
        } });
        after.controls.setCachedMessage(original);
        await after.run({ ...after.context, message: original });
        assert.equal(after.reads.length, 2);
        assert.equal(after.requests.length, 1);
        assert.deepEqual(after.writes, []);
        assert.ok(bytes.every(byte => byte === 0));
    });
});

test("declines unsupported or mismatched selection data before showing an action or fetching", async t => {
    assert.equal(fixture(t, { bounded: false }).module, undefined);
    assert.equal(fixture(t, { nativeSave: false }).module, undefined);
    const f = fixture(t);
    const variants = [
        { filename: "SPOILER_clip.mp4" }, { ephemeral: true }, { is_spoiler: true }, { is_thumbnail: true }, { flags: 8 },
        { size: 0 }, { size: 8 * 1024 * 1024 + 1 }, { size: "16" }, { content_type: "application/x-msdownload" },
        { url: first.url.replace("cdn.discordapp.com", "media.discordapp.net") },
        { url: first.url.replace("cdn.discordapp.com", "example.invalid") },
        { url: first.url.replace(firstId, secondId) }, { url: first.url.replace(channel, otherChannel) },
        { url: first.url + "&width=320" }, { url: first.url + "#fragment" }, { url: first.url + "&" }, { url: first.url.split("?", 1)[0] + "?ex=ab" },
        { filename: "CON.mp4", url: first.url.replace("clip.mp4", "CON.mp4") },
        { filename: "file.mp4.exe", url: first.url.replace("clip.mp4", "file.mp4.exe") }
    ];
    for (const variation of variants) {
        const context = { ...f.context, message: { ...chosenMessage, attachments: [{ ...first, ...variation }] } };
        assert.equal(f.action.visible(context), false);
        await f.run(context);
    }
    for (const context of [
        { ...f.context, channelId: otherChannel }, { ...f.context, currentUserId: otherAccount },
        { ...f.context, messageId: otherChannel },
        { ...f.context, message: { ...chosenMessage, flags: 64 } },
        { ...f.context, message: { ...chosenMessage, attachments: [first, first] } }
    ]) assert.equal(f.action.visible(context), false);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.requests, []);
});

test("cancel or invalidated foreground and cache scopes prevent downloading or offering bytes", async t => {
    for (const outcome of ["cancel", "switch", "navigate", "wrong cache account", "cache attachment changed", "redacted after fetch", "unload after fetch"]) {
        await t.test(outcome, async sub => {
            const f = fixture(sub, {
                onChoose(controls) {
                    if (outcome === "cancel") return 2;
                    if (outcome === "switch") { controls.place.currentUserId = otherAccount; controls.switchAccount(otherAccount); }
                    if (outcome === "navigate") controls.place.channelId = otherChannel;
                    if (outcome === "wrong cache account") controls.setCacheAccount(otherAccount);
                    if (outcome === "cache attachment changed") controls.setCachedMessage({ ...chosenMessage, attachments: [second] });
                    return 0;
                },
                onFetch(controls) {
                    if (outcome === "redacted after fetch") controls.setCachedMessage({ ...chosenMessage, redacted: true });
                    if (outcome === "unload after fetch") controls.unload();
                    return { status: 200, body: mp4.slice() };
                }
            });
            await f.run();
            assert.deepEqual(f.writes, []);
            assert.equal(f.requests.length, outcome.endsWith("after fetch") ? 1 : 0);
            if (outcome === "unload after fetch") assert.equal(f.removed(), 1);
        });
    }
});

test("only full, exact-length, matching video responses reach the native chooser", async t => {
    const invalid = [
        ["partial response", { status: 206, body: mp4.slice() }],
        ["redirect response", { status: 302, body: mp4.slice() }],
        ["short bytes", { status: 200, body: mp4.slice(0, -1) }],
        ["excess bytes", { status: 200, body: new Uint8Array(mp4.length + 1) }],
        ["wrong container", { status: 200, body: new Uint8Array(mp4.length) }]
    ];
    for (const [name, response] of invalid) await t.test(name, async sub => {
        const f = fixture(sub, { onFetch: () => response });
        await f.run();
        assert.deepEqual(f.writes, []);
        assert.match(f.toasts.at(-1), /Impossible de lire la vidéo complète/);
    });
    const exists = fixture(t, { saveResult: "exists" });
    await exists.run();
    assert.equal(exists.writes.length, 1, "accept the native refusal without retrying or overwriting");
    assert.match(exists.toasts.at(-1), /existe déjà/);
});

test("accepts real local MP4 and WebM files through the same bounded download and native-save flow", {
    skip: !process.env.MIDNIGHTCORD_GIF_FIXTURES
}, async t => {
    for (const [file, type, template] of [["clip.mp4", "video/mp4", first], ["clip.webm", "video/webm", second]]) {
        const source = await readFile(join(process.env.MIDNIGHTCORD_GIF_FIXTURES, file));
        const attachment = { ...template, filename: file, url: `${prefix}${template.id}/${file}`, content_type: type, size: source.length };
        const f = fixture(t, { onFetch: () => ({ status: 200, body: Uint8Array.from(source) }) });
        const message = { ...chosenMessage, attachments: [attachment] };
        f.controls.setCachedMessage(message);
        await f.run({ ...f.context, message });
        assert.deepEqual(f.requests, [{ address: attachment.url, limits: { maxBytes: source.length } }]);
        assert.equal(f.writes[0].filename, file);
        assert.deepEqual(Buffer.from(f.writes[0].bytes), source);
    }
});
