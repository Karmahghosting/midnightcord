/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerKeepCurrentChannel } from "../keep-current-channel.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const first = "323456789012345679";
const second = "423456789012345680";
const third = "523456789012345681";
const guild = "623456789012345682";
const prefix = "midnightcord.keep-current-channel.v1:";
const dm = channelId => ({ channelId, guildId: null });
const server = channelId => ({ channelId, guildId: guild });

function fixture(t, { enabled = true, saved, hold } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY,v BLOB); CREATE TABLE guilds(k TEXT PRIMARY KEY,v BLOB);");
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, Buffer.from(JSON.stringify(value)));
    const cacheKey = (guildId, id) => (guildId ?? "0").padStart(20, "0") + ":" + id.padStart(20, "0");
    const setOwner = id => put("meta", "me", { id });
    const setGuild = value => put("guilds", guild, { properties: { id: guild }, ...value });
    const setChannel = (place, data) => put("channels", cacheKey(place.guildId, place.channelId),
        { id: place.channelId, type: place.guildId ? 0 : 1, ...(place.guildId && { guild_id: place.guildId }), ...data });
    setOwner(account);
    setGuild();
    setChannel(dm(first));
    setChannel(server(second));
    setChannel(dm(third), { type: 3 });

    const storage = new Map(saved);
    const queries = [];
    const writes = [];
    const opened = [];
    const reads = [];
    const timers = [];
    const settings = { keepCurrentChannelEnabled: enabled };
    let hooks, onSwitch, onUnload;
    let place = { currentUserId: account };

    const module = registerKeepCurrentChannel({
        settings: { define(schema) { hooks = schema; return settings; } },
        storage: {
            get(key) { reads.push(key); return storage.get(key); },
            set(key, value) { writes.push({ key, value }); storage.set(key, value); }
        },
        stores: { async sql(query, ...args) {
            queries.push(args);
            const bindings = Object.fromEntries(args.map((value, index) => ["?" + (index + 1), value]));
            const rows = db.prepare(query).all(bindings);
            await hold?.();
            return rows;
        } },
        ui: { currentPlace: () => ({ ...place }), openUrl(url) { opened.push(url); } },
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); },
        onAccountSwitch(callback) { onSwitch = callback; },
        onUnload(callback) { onUnload = callback; }
    }, { enabled });

    async function wake() {
        assert.equal(timers.length, 1);
        const timer = timers.shift();
        assert.equal(timer.ms, 3_000);
        timer.resolve();
        await setImmediate();
    }

    return {
        hooks, module, setGuild, setChannel, setOwner, reads, writes, opened, queries, storage, timers, wake,
        setPlace(value) { place = value; },
        async start() { module.refresh(); await setImmediate(); },
        change(value) { settings.keepCurrentChannelEnabled = value; hooks.keepCurrentChannelEnabled.onChange(); },
        switchTo(value) { onSwitch(value); },
        unload() { onUnload(); }
    };
}

test("restores a cached channel on startup and records the next verified place once", async t => {
    const saved = new Map([[prefix + account, server(second)]]);
    const env = fixture(t, { saved });
    assert.equal(env.hooks.keepCurrentChannelEnabled.type, "switch");
    env.setPlace({ currentUserId: account, channelId: first });
    await env.start();
    assert.deepEqual(env.opened, ["discord://-/channels/" + guild + "/" + second]);
    await env.wake();
    assert.deepEqual(env.writes, []);
    assert.equal(env.queries.length, 1);
    env.setPlace({ currentUserId: account, ...server(second) });
    await env.wake();
    assert.deepEqual(env.writes, []);
    env.setPlace({ currentUserId: account, channelId: first });
    await env.wake();
    await env.wake();
    assert.deepEqual(env.writes, [{ key: prefix + account, value: dm(first) }]);
    assert.equal(env.queries.length, 2);
    assert.equal(env.opened.length, 1);
});

test("two restarts follow the last manual choice, even after Discord restores the route itself", async t => {
    const previous = fixture(t);
    previous.setPlace({ currentUserId: account, ...server(second) });
    await previous.start();
    previous.unload();
    const restored = fixture(t, { saved: previous.storage });
    await restored.start();
    assert.deepEqual(restored.opened, ["discord://-/channels/" + guild + "/" + second]);
    restored.setPlace({ currentUserId: account, ...server(second) });
    await restored.wake();
    restored.setPlace({ currentUserId: account, ...dm(third) });
    await restored.wake();
    restored.unload();
    const last = fixture(t, { saved: restored.storage });
    last.setPlace({ currentUserId: account, ...dm(third) });
    await last.start();
    last.setPlace({ currentUserId: account, ...dm(first) });
    await last.wake();
    assert.deepEqual(last.opened, []);
    assert.deepEqual(last.writes, [{ key: prefix + account, value: dm(first) }]);
});

test("retries a manually selected route after returning to the saved one", async t => {
    const env = fixture(t, { saved: new Map([[prefix + account, dm(first)]]) });
    env.setPlace({ currentUserId: account, ...dm(first) });
    await env.start();
    env.setGuild({ unavailable: true });
    env.setPlace({ currentUserId: account, ...server(second) });
    for (let i = 0; i < 4; i++) await env.wake();
    env.setPlace({ currentUserId: account, ...dm(first) });
    await env.wake();
    env.setGuild();
    env.setPlace({ currentUserId: account, ...server(second) });
    await env.wake();
    assert.deepEqual(env.writes, [{ key: prefix + account, value: server(second) }]);
});

test("keeps account histories separate while the native account and cache switch", async t => {
    const env = fixture(t, { saved: new Map([[prefix + account, server(second)], [prefix + otherAccount, dm(third)]]) });
    await env.start();
    env.switchTo(otherAccount);
    await env.wake();
    assert.deepEqual(env.reads, [prefix + account]);
    env.setPlace({ currentUserId: otherAccount });
    await env.wake();
    assert.equal(env.opened.length, 1);
    assert.deepEqual(env.reads, [prefix + account, prefix + otherAccount]);
    env.setOwner(otherAccount);
    await env.wake();
    assert.deepEqual(env.opened, ["discord://-/channels/" + guild + "/" + second, "discord://-/channels/@me/" + third]);
    assert.deepEqual(env.writes, []);
});

test("switching to a ready account restores immediately and repeated signals share the same check", async t => {
    let resolve;
    const delayed = new Promise(ready => { resolve = ready; });
    const env = fixture(t, { saved: new Map([[prefix + otherAccount, dm(third)]]), hold: () => delayed });
    await env.start();
    env.setOwner(otherAccount);
    env.setPlace({ currentUserId: otherAccount });
    env.switchTo(otherAccount);
    env.switchTo(otherAccount);
    assert.deepEqual(env.reads, [prefix + account, prefix + otherAccount]);
    assert.equal(env.queries.length, 1);
    await env.wake();
    assert.equal(env.queries.length, 1);
    resolve();
    await setImmediate();
    assert.deepEqual(env.opened, ["discord://-/channels/@me/" + third]);
    await env.wake();
    assert.equal(env.opened.length, 1);
    assert.equal(env.timers.length, 1);
});

test("a fast switch back ignores the previous account's pending restore", async t => {
    let resolve;
    const delayed = new Promise(ready => { resolve = ready; });
    const env = fixture(t, { saved: new Map([[prefix + otherAccount, dm(third)]]), hold: () => delayed });
    await env.start();
    env.setOwner(otherAccount);
    env.setPlace({ currentUserId: otherAccount });
    env.switchTo(otherAccount);
    env.setOwner(account);
    env.setPlace({ currentUserId: account });
    env.switchTo(account);
    resolve();
    await setImmediate();
    assert.deepEqual(env.opened, []);
    assert.deepEqual(env.writes, []);
});

test("leaves a newly selected channel alone if a saved route verifies late", async t => {
    let resolve;
    const delayed = new Promise(ready => { resolve = ready; });
    const env = fixture(t, { hold: () => delayed, saved: new Map([[prefix + account, dm(first)]]) });
    await env.start();
    env.setPlace({ currentUserId: account, ...server(second) });
    resolve();
    await setImmediate();
    await env.wake();
    assert.deepEqual(env.opened, []);
    assert.deepEqual(env.writes, [{ key: prefix + account, value: server(second) }]);
});

test("checks only the saved route, then keeps it if the guild or channel is unavailable", async t => {
    const env = fixture(t, { saved: new Map([[prefix + account, server(second)]]) });
    env.setGuild({ unavailable: true });
    await env.start();
    env.setGuild();
    env.setChannel(server(second), { flags: 1 << 17 });
    for (let index = 0; index < 5; index++) await env.wake();
    assert.equal(env.queries.length, 4);
    assert.ok(env.queries.every(args => args[0] === account && args[2] === second && args[3] === guild));
    assert.deepEqual(env.opened, []);
    assert.deepEqual(env.writes, []);
    assert.deepEqual(env.storage.get(prefix + account), server(second));
});

test("checks the switch setting and drops cache results after disabling or unloading", async t => {
    let resolve;
    const delayed = new Promise(ready => { resolve = ready; });
    const env = fixture(t, { enabled: false, hold: () => delayed, saved: new Map([[prefix + account, dm(third)]]) });
    assert.equal(env.hooks.keepCurrentChannelEnabled.default, false);
    await env.start();
    assert.deepEqual(env.reads, []);
    env.change(true);
    assert.equal(env.queries.length, 1);
    env.change(false);
    resolve();
    await setImmediate();
    assert.deepEqual(env.opened, []);
    assert.deepEqual(env.timers, []);
    env.change(true);
    await setImmediate();
    assert.deepEqual(env.opened, ["discord://-/channels/@me/" + third]);
    env.unload();
    await env.wake();
    assert.deepEqual(env.timers, []);
    assert.equal(env.queries.length, 2);
});
