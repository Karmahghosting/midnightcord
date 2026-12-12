/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerLastActive } from "../last-active.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guild = "323456789012345678";
const otherGuild = "423456789012345678";
const channel = "523456789012345678";
const otherChannel = "623456789012345678";
const author = "723456789012345678";
const olderMessage = "823456789012345678";
const newerMessage = "923456789012345678";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");
const link = id => `discord://-/channels/${guild}/${channel}/${id}`;
const userMenu = { target: "user", id: author, userId: author, currentUserId: account };
const channelMenu = { target: "channel", id: channel, channelId: channel, currentUserId: account };

function fixture(t, { enabled = true, omit, get } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) {
        db.exec(`CREATE TABLE ${table} (k TEXT NOT NULL PRIMARY KEY, v BLOB NOT NULL) WITHOUT ROWID`);
    }
    const put = (table, id, value) => db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`)
        .run(id, Buffer.from(JSON.stringify(value)));
    put("meta", "me", { id: account });
    const room = { id: channel, guild_id: guild, type: 0 };
    put("channels", key(guild, channel), room);

    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const settings = { lastActiveEnabled: enabled };
    const menus = new Map();
    const urls = [];
    const toasts = [];
    const requests = [];
    const apiRequests = [];
    const results = [];
    let switchAccount, unload, schema, pending, openError;
    const host = {
        settings: { define(spec) {
            schema = spec;
            settings.lastActiveEnabled = spec.lastActiveEnabled.default;
            return settings;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMenuAction(menu) {
                menus.set(menu.target, menu);
                return () => { menus.delete(menu.target); };
            },
            openUrl(url) { if (openError) throw openError; urls.push(url); },
            toast: value => toasts.push(value)
        },
        ...(get && { discord: { async getForForeground(...args) {
            apiRequests.push(args);
            return get(...args);
        } } }),
        stores: { async sql(query, ...values) {
            requests.push(values);
            const args = Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value]));
            const rows = db.prepare(query).all(args);
            results.push(rows);
            if (pending) await pending;
            return rows;
        } },
        onAccountSwitch(change) { switchAccount = change; },
        onUnload(cleanup) { unload = cleanup; }
    };
    if (omit) delete host.ui[omit];
    const module = registerLastActive(host, { enabled });
    return {
        module, host, menus, urls, toasts, requests, apiRequests, results, place, put,
        get schema() { return schema; },
        updateChannel(overrides) { put("channels", key(guild, channel), { ...room, ...overrides }); },
        message(id, fields = {}, roomId = channel) {
            put("messages", key(roomId, id), { id, channel_id: channel, guild_id: guild, type: 0, author: { id: author }, ...fields });
        },
        toggle(value) { settings.lastActiveEnabled = value; schema.lastActiveEnabled.onChange(); },
        defer(promise) { pending = promise; },
        failOpen() { openError = new Error("Missing handler"); },
        switchTo(value) { place.currentUserId = value; switchAccount(value); },
        unload() { unload(); }
    };
}

test("registers both opt-in native context actions and reads only after a click", async t => {
    const f = fixture(t, { enabled: false });
    f.message(olderMessage);
    f.message(newerMessage, { type: 19, author: { id: account } });
    const user = f.menus.get("user");
    const room = f.menus.get("channel");
    assert.equal(f.module.title, "LastActive");
    assert.equal(f.schema.lastActiveEnabled.default, false);
    assert.equal(user.visible(userMenu), false);
    user.onPress(userMenu);
    assert.deepEqual(f.requests, []);
    f.toggle(true);
    assert.equal(user.visible(userMenu), true);
    assert.equal(room.visible(channelMenu), true);
    assert.deepEqual(f.requests, []);

    user.onPress(userMenu);
    room.onPress(channelMenu);
    await setImmediate();
    assert.deepEqual(f.urls, [link(olderMessage)]);
    room.onPress(channelMenu);
    await setImmediate();
    assert.deepEqual(f.urls, [link(olderMessage), link(newerMessage)]);
    assert.deepEqual(f.requests.map(args => args[5]), [author, account]);
    assert.deepEqual(f.results.map(rows => rows.map(row => ({ ...row }))), [[{ id: olderMessage }], [{ id: newerMessage }]]);
});

test("chooses the latest exact visible matching row and checks its key, channel, guild and author", async t => {
    const f = fixture(t);
    const user = f.menus.get("user");
    f.message(olderMessage);
    f.message(newerMessage, { channel_id: otherChannel });
    f.message("923456789012345679", { guild_id: otherGuild });
    f.message("923456789012345680", { author: { id: account } });
    f.message("923456789012345681", { flags: 1 << 6 });
    f.message("923456789012345682", { flags: 1 << 7 });
    f.message("923456789012345683", { deleted: true });
    f.message("923456789012345684", { type: 23 });
    f.message("923456789012345685", { deleted_at: "2026-12-12T00:00:00.000Z" });
    f.message("923456789012345686", { redacted: true });
    f.message("923456789012345687", { webhook_id: author });
    f.message("923456789012345688", { author: { id: author, system: true } });
    f.message("923456789012345689", { id: newerMessage });
    f.message("923456789012345690", {}, otherChannel);
    f.message("923456789012345691", { type: "0" });
    f.message("99999999999999999999");
    user.onPress(userMenu);
    await setImmediate();
    assert.deepEqual(f.urls, [link(olderMessage)]);

    f.message(newerMessage, { type: 19, guild_id: undefined, attachments: [{ filename: "image.png" }] });
    user.onPress(userMenu);
    await setImmediate();
    assert.deepEqual(f.urls, [link(olderMessage), link(newerMessage)]);
});

test("does not use a wrong or unsafe context, even when pressed directly", t => {
    const f = fixture(t);
    const user = f.menus.get("user");
    const room = f.menus.get("channel");
    for (const invalid of [
        { ...userMenu, currentUserId: otherAccount }, { ...userMenu, userId: account },
        { ...userMenu, channelId: otherChannel }, { ...userMenu, guildId: otherGuild },
        { ...userMenu, id: author + "?next=1" }, { ...userMenu, target: "guild" }
    ]) {
        assert.equal(user.visible(invalid), false);
        user.onPress(invalid);
    }
    const notOpen = { ...channelMenu, id: otherChannel, channelId: otherChannel };
    assert.equal(room.visible(notOpen), false);
    room.onPress(notOpen);
    const tracked = { ...f.place };
    for (const changes of [{ guildId: "invalid" }, { currentUserId: null }, { channelId: null }]) {
        Object.assign(f.place, tracked, changes);
        assert.equal(user.visible(userMenu), false);
        user.onPress(userMenu);
    }
    assert.deepEqual(f.requests, []);
});

test("does not return messages from a different account cache or hidden, NSFW, or non-text channel", async t => {
    const f = fixture(t);
    f.message(newerMessage);
    const user = f.menus.get("user");
    f.put("meta", "me", { id: otherAccount });
    user.onPress(userMenu);
    await setImmediate();
    f.put("meta", "me", { id: account });
    for (const overrides of [{ flags: 1 << 17 }, { nsfw: true }, { type: 12 }, { guild_id: otherGuild }, { id: otherChannel }]) {
        f.updateChannel(overrides);
        user.onPress(userMenu);
        await setImmediate();
    }
    assert.deepEqual(f.urls, []);
    assert.deepEqual(f.results, Array.from({ length: 6 }, () => []));
});

test("bounded by the latest 128 cached rows in the selected channel", async t => {
    const f = fixture(t);
    f.message(olderMessage);
    for (let i = 0n; i < 128n; i++) {
        f.message(String(BigInt(newerMessage) + i), { author: { id: account } });
    }
    f.menus.get("user").onPress(userMenu);
    await setImmediate();
    assert.deepEqual(f.urls, []);
    assert.equal(f.toasts.length, 1);
    assert.match(f.toasts[0], /en cache/u);
});

test("cancels a delayed search when the channel changes, settings toggle, account switches, or module unloads", async t => {
    for (const cancel of [
        f => { f.place.channelId = otherChannel; },
        f => { f.toggle(false); f.toggle(true); },
        f => { f.switchTo(otherAccount); f.switchTo(account); },
        f => f.unload()
    ]) {
        const f = fixture(t);
        const menu = f.menus.get("user");
        f.message(newerMessage);
        let release;
        f.defer(new Promise(resolve => { release = resolve; }));
        menu.onPress(userMenu);
        assert.equal(f.requests.length, 1);
        cancel(f);
        release();
        await setImmediate();
        assert.deepEqual(f.urls, []);
        assert.deepEqual(f.toasts, []);
    }
});

test("reports a launch failure and revokes both menu actions on unload", async t => {
    const f = fixture(t);
    const menu = f.menus.get("user");
    f.message(olderMessage);
    f.failOpen();
    menu.onPress(userMenu);
    await setImmediate();
    assert.deepEqual(f.urls, []);
    assert.equal(f.toasts.length, 1);
    assert.match(f.toasts[0], /Impossible d’ouvrir/u);
    f.unload();
    assert.equal(f.menus.size, 0);
    assert.equal(menu.visible(userMenu), false);
    menu.onPress(userMenu);
    assert.equal(f.requests.length, 1);
});

test("requires native menu, navigation and foreground capabilities", t => {
    for (const omit of ["addMenuAction", "openUrl", "currentPlace"]) {
        const f = fixture(t, { omit });
        assert.equal(f.module, undefined);
        assert.equal(f.menus.size, 0);
        assert.equal(f.schema, undefined);
    }
});

const indexedMessage = (overrides = {}) => ({ id: newerMessage, channel_id: channel, guild_id: guild, type: 0, author: { id: author }, ...overrides });
const indexResponse = (rows, extra = {}) => ({ status: 200, ok: true, text: () => JSON.stringify({ messages: rows, ...extra }) });
const indexPath = (id = author) => "/guilds/" + guild + "/messages/search?channel_id=" + channel + "&author_id=" + id + "&sort_by=timestamp&sort_order=desc&limit=1";

test("a native scoped host searches Discord for the exact active guild channel and author on request", async t => {
    const f = fixture(t, { get: (_owner, path) => indexResponse([[indexedMessage({ author: { id: path.includes("author_id=" + account) ? account : author } })]]) });
    const menu = f.menus.get("user");
    assert.equal(menu.visible(userMenu), true);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.apiRequests, []);
    menu.onPress(userMenu);
    await setImmediate();
    assert.deepEqual(f.requests, [[account, key(guild, channel), channel, guild]]);
    assert.deepEqual(f.apiRequests, [[account, indexPath()]]);
    assert.deepEqual(f.urls, [link(newerMessage)]);
    f.menus.get("channel").onPress(channelMenu);
    await setImmediate();
    assert.deepEqual(f.apiRequests.at(-1), [account, indexPath(account)]);
    assert.deepEqual(f.urls, [link(newerMessage), link(newerMessage)]);
});

test("indexed results never open foreign, expired, multiple or nonvisible hits", async t => {
    const failures = [
        indexResponse([[indexedMessage({ channel_id: otherChannel })]]),
        indexResponse([[indexedMessage({ guild_id: otherGuild })]]),
        indexResponse([[indexedMessage({ author: { id: account } })]]),
        indexResponse([[indexedMessage({ flags: 1 << 6 })]]),
        indexResponse([[indexedMessage({ deleted_at: "2026-12-12" })]]),
        indexResponse([[indexedMessage(), indexedMessage({ id: olderMessage })]]),
        indexResponse([[indexedMessage()]], { doing_deep_historical_index: true }),
        indexResponse([]),
        { status: 202, ok: true, text() { assert.fail("Indexing has no result"); } },
        { status: 403, ok: false, text() { assert.fail("Denied search cannot be decoded"); } }
    ];
    for (const response of failures) {
        const f = fixture(t, { get: () => response });
        f.message(olderMessage);
        f.menus.get("user").onPress(userMenu);
        await setImmediate();
        assert.equal(f.apiRequests.length, 1);
        assert.deepEqual(f.urls, []);
        assert.equal(f.toasts.length, 1);
    }
});

test("search is not sent for an unverified room and ignores its response after the foreground changes", async t => {
    const denied = fixture(t, { get: () => assert.fail("Wrong room must not reach Discord") });
    denied.updateChannel({ flags: 1 << 17 });
    denied.menus.get("user").onPress(userMenu);
    await setImmediate();
    assert.deepEqual(denied.apiRequests, []);
    const gate = Promise.withResolvers();
    const f = fixture(t, { get: () => gate.promise });
    f.menus.get("user").onPress(userMenu);
    await setImmediate();
    assert.equal(f.apiRequests.length, 1);
    f.switchTo(otherAccount);
    gate.resolve({ status: 200, ok: true, text() { assert.fail("Stale response cannot be consumed"); } });
    await setImmediate();
    assert.deepEqual(f.urls, []);
});

test("native DM scope with no guild field reads one bounded private cache and never searches a guild", async t => {
    const f = fixture(t, { get: () => assert.fail("Private channel must use the exact cache") });
    delete f.place.guildId;
    f.message(newerMessage, { guild_id: undefined });
    f.put("channels", key("0", channel), { id: channel, type: 1 });
    f.menus.get("user").onPress(userMenu);
    await setImmediate();
    assert.deepEqual(f.urls, ["discord://-/channels/@me/" + channel + "/" + newerMessage]);
    assert.deepEqual(f.requests, [[account, key("0", channel), channel, "", channel.padStart(20, "0"), author]]);
    f.put("channels", key("0", channel), { id: channel, type: 1, is_message_request: true });
    f.menus.get("user").onPress(userMenu);
    await setImmediate();
    assert.equal(f.urls.length, 1);
    assert.deepEqual(f.apiRequests, []);
});
