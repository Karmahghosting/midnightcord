/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { unzipSync } from "fflate";

import { registerDownloadAllAttachments } from "../download-all-attachments.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const guild = "323456789012345679";
const channel = "423456789012345679";
const messageId = "523456789012345679";
const firstId = "623456789012345679";
const secondId = "723456789012345679";
const thirdId = "823456789012345679";
const otherChannel = "923456789012345679";
const signature = `?ex=ab&is=cd&hm=${"e".repeat(64)}`;
const available = [Uint8Array.of(42, 0, 0xff), Uint8Array.of(0xc3, 0xa9), new Uint8Array()];
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function file(id, filename, bytes = available[0]) {
    return { id, filename, size: bytes.length, url: `https://cdn.discordapp.com/attachments/${channel}/${id}/${encodeURIComponent(filename)}${signature}` };
}
const files = [
    file(firstId, "résumé.txt", available[0]),
    file(secondId, "Résumé.txt", available[1]),
    file(thirdId, "Résumé_1.txt", available[2])
];

function fixture(t, { attachmentList = files, isDm = false, onFetch, onSleep, saveResult = "saved", readBytes = true, nativeSave = true } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB);");
    const rows = Object.fromEntries(["meta", "channels", "messages"].map(name => [
        name, db.prepare(`INSERT OR REPLACE INTO ${name} VALUES (?, ?)`)
    ]));
    const insert = (table, key, value) => rows[table].run(key, JSON.stringify(value));
    const requests = [], writes = [], reads = [], toasts = [], responseBodies = [], yields = [];
    const place = { currentUserId: account, channelId: channel, guildId: isDm ? null : guild };
    const message = { id: messageId, channel_id: channel, flags: 0, attachments: attachmentList, content: "private context not read" };
    const context = { currentUserId: account, channelId: channel, messageId, message: structuredClone(message) };
    const channelKey = key(place.guildId ?? "0", channel);
    const messageKey = key(channel, messageId);
    const setAccount = id => insert("meta", "me", { id });
    const setChannel = (overrides = {}) => insert("channels", channelKey, {
        id: channel, type: isDm ? 1 : 0, flags: 0, ...(isDm ? {} : { guild_id: guild }), ...overrides
    });
    const setMessage = overrides => insert("messages", messageKey, { ...message, ...overrides });
    setAccount(account);
    setChannel();
    setMessage();
    let action, switchAccount, unload, removed = 0;
    const module = registerDownloadAllAttachments({
        platform: "windows",
        settings: { define(schema) { return { downloadAllAttachmentsEnabled: schema.downloadAllAttachmentsEnabled.default }; } },
        stores: { async sql(query, ...args) {
            assert.doesNotMatch(query, /\$\.content/);
            reads.push(args);
            const binds = Object.fromEntries(args.map((param, index) => [`?${index + 1}`, param]));
            return db.prepare(query).all(binds);
        } },
        async sleep(delay) { yields.push(delay); await onSleep?.(controls); },
        ...(readBytes && { async fetchBytes(address, limits) {
            requests.push({ address, limits });
            const reply = await (onFetch?.(requests.length - 1, controls)
                ?? { status: 200, body: available[requests.length - 1].slice() });
            responseBodies.push(reply.body);
            return reply;
        } }),
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAction(candidate) { action = candidate; return () => { removed++; }; },
            ...(nativeSave && { async offerFileDownload(file) {
                writes.push({ filename: file.filename, snapshot: file.data.slice(), bytes: file.data });
                return saveResult;
            } }),
            toast(value) { toasts.push(value); }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled: true });
    const controls = { place, setAccount, setChannel, setMessage, switchAccount, unload };
    async function run(value = context) { action.onPress(value); await setImmediate(); }
    return { action, context, controls, module, requests, writes, reads, toasts, responseBodies, yields, run, removed: () => removed };
}

test("saves all selected original files as one complete ZIP and preserves safe duplicate names and empty files", async t => {
    const f = fixture(t);
    assert.equal(f.action.visible(f.context), true);
    assert.deepEqual(f.requests, []);
    await f.run();
    assert.deepEqual(f.requests, files.map(({ url, size }) => ({ address: url, limits: { maxBytes: Math.max(1, size) } })));
    assert.equal(f.writes[0].filename, `pieces-jointes-${messageId}.zip`);
    const { snapshot, bytes } = f.writes[0];
    assert.deepEqual(unzipSync(snapshot), {
        "résumé.txt": available[0], "Résumé_2.txt": available[1], "Résumé_1.txt": available[2]
    });
    assert.ok(bytes.every(value => value === 0));
    assert.ok(f.responseBodies.every(body => body.every(value => value === 0)));
    assert.equal(f.reads.length, 4);
    assert.ok(f.reads.every(args => JSON.stringify(args) === JSON.stringify([
        account, key(guild, channel), key(channel, messageId), messageId, channel, guild
    ])));
    assert.deepEqual(f.toasts, ["Archive des pièces jointes enregistrée."]);
});

test("yields between large ZIP chunks and cancels work if the foreground changes between chunks", async t => {
    const content = new Uint8Array(650_000).fill(222);
    const attachment = file(firstId, "large.bin", content);
    const onFetch = () => ({ status: 200, body: content.slice() });
    const f = fixture(t, { attachmentList: [attachment], onFetch });
    await f.run();
    assert.deepEqual(f.yields, [0, 0]);
    assert.deepEqual(unzipSync(f.writes[0].snapshot)["large.bin"], content);

    const changed = fixture(t, {
        attachmentList: [attachment], onFetch, onSleep({ place }) { place.channelId = otherChannel; }
    });
    await changed.run();
    assert.deepEqual(changed.yields, [0]);
    assert.deepEqual(changed.writes, []);
    assert.ok(changed.responseBodies[0].every(value => value === 0));
});

test("allows a verified active DM and respects a native picker refusal without trying another write", async t => {
    const f = fixture(t, { attachmentList: [files[0]], isDm: true, saveResult: "exists" });
    await f.run();
    assert.deepEqual(f.reads[0], [account, key("0", channel), key(channel, messageId), messageId, channel, ""]);
    assert.equal(f.writes.length, 1);
    assert.match(f.toasts[0], /existe déjà/);
});

test("blocks bad paths, duplicate IDs, hidden files and foreign destinations before any request", async t => {
    assert.equal(fixture(t, { nativeSave: false }).module, undefined);
    assert.equal(fixture(t, { readBytes: false }).module, undefined);
    const f = fixture(t);
    const rejects = [
        file(secondId, "../outside.txt"), file(secondId, "C:\\outside.txt"), file(secondId, "__proto__"),
        file(secondId, "CON .txt"), file(secondId, "COM¹.mp3"), file(secondId, "name\u202e.txt"),
        file(secondId, "file."), file(secondId, "SPOILER_hidden.txt"),
        { ...files[1], ephemeral: true }, { ...files[1], flags: 8 },
        { ...files[1], url: files[1].url.replace("cdn.discordapp.com", "example.invalid") },
        { ...files[1], url: files[1].url.replace(channel, otherChannel) },
        { ...files[1], url: files[1].url + "&width=100" },
        files[0]
    ];
    for (const unsafe of rejects) {
        const context = { ...f.context, message: { ...f.context.message, attachments: [files[0], unsafe] } };
        assert.equal(f.action.visible(context), false);
        await f.run(context);
    }
    for (const context of [
        { ...f.context, currentUserId: otherAccount },
        { ...f.context, channelId: otherChannel },
        { ...f.context, message: { ...f.context.message, flags: 64 } }
    ]) await f.run(context);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.writes, []);
});

test("rechecks the exact foreground cache, including loss of channel visibility or revocation during a batch", async t => {
    for (const corruption of [
        f => f.controls.setAccount(otherAccount),
        f => f.controls.setChannel({ flags: 1 << 17 }),
        f => f.controls.setChannel({ guild_id: otherChannel }),
        f => f.controls.setMessage({ deleted: true }),
        f => f.controls.setMessage({ redacted: true }),
        f => f.controls.setMessage({ attachments: [files[1], files[0], files[2]] }),
        f => f.controls.setMessage({ attachments: [files[0], { ...files[1], size: 50 }, files[2]] })
    ]) {
        const f = fixture(t);
        corruption(f);
        await f.run();
        assert.deepEqual(f.requests, []);
        assert.deepEqual(f.writes, []);
    }
    for (const revoke of [
        c => c.setChannel({ flags: 1 << 17 }),
        c => c.setMessage({ deleted: true }),
        c => { c.place.channelId = otherChannel; },
        c => { c.place.currentUserId = otherAccount; c.switchAccount(otherAccount); },
        c => c.unload()
    ]) {
        const f = fixture(t, { onFetch(_, c) { revoke(c); return { status: 200, body: available[0].slice() }; } });
        await f.run();
        assert.equal(f.requests.length, 1);
        assert.deepEqual(f.writes, []);
        assert.ok(f.responseBodies[0].every(value => value === 0));
    }
});

test("offers no archive for partial, failed or mismatched bytes or when ZIP overhead exceeds the cap", async t => {
    for (const incomplete of [
        { status: 206, body: available[1].slice() },
        { status: 302, body: available[1].slice() },
        { status: 403, body: new Uint8Array() },
        { status: 200, body: Uint8Array.of(1) },
        { status: 200, body: Uint8Array.of(1, 2, 3) }
    ]) {
        const f = fixture(t, { onFetch(index) { return index === 1 ? incomplete : { status: 200, body: available[0].slice() }; } });
        await f.run();
        assert.equal(f.requests.length, 2);
        assert.deepEqual(f.writes, []);
        assert.ok(f.responseBodies.every(body => body.every(value => value === 0)));
    }

    const tooBig = files.slice(0, 2).map(item => ({ ...item, size: 4 * 1024 * 1024 }));
    const f = fixture(t, { attachmentList: tooBig });
    await f.run();
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.writes, []);
    assert.match(f.toasts[0], /8 Mio/);
});
