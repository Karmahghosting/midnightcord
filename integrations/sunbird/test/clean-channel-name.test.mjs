/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { registerCleanChannelName } from "../clean-channel-name.mts";
import { logCacheKey } from "../message-log-cache-scope.mts";

const owner = "100000000000000001";
const guild = "200000000000000001";
const channelId = "300000000000000001";

function fixture(t, { sleep, beforeRead, place, persisted = false } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT);");
    db.prepare("INSERT INTO meta VALUES('me',?)").run(JSON.stringify({ id: owner }));
    const save = (fields, id = channelId) => db.prepare("INSERT OR REPLACE INTO channels VALUES(?,?)").run(logCacheKey(guild, id),
        JSON.stringify({ id, guild_id: guild, type: 0, name: "🎨│ᴅᴇꜱꜱɪɴ", ...fields }));
    save({});
    const settings = { cleanChannelNameEnabled: false };
    const events = {};
    const updates = [];
    let active, stop, change, switched, reads = 0;
    const { module } = registerCleanChannelName({
        sleep,
        settings: { define(schema) { change = schema.cleanChannelNameEnabled.onChange; return settings; } },
        ui: {
            supportsChannelLabel: true,
            currentPlace: place ?? (() => ({ currentUserId: owner, guildId: guild })),
            addChannelDecoration(options) {
                assert.equal(options.side, "label");
                active = options;
                return Object.assign(() => { active = undefined; }, { update(id) { updates.push(id); } });
            }
        },
        stores: { async sql(query, ...args) {
            reads++;
            beforeRead?.(reads, save, Object.keys(JSON.parse(args[1])));
            return db.prepare(query).all(Object.fromEntries(args.map((value, i) => ["?" + (i + 1), value])));
        } },
        gateway: { channelUpdate: "update", channelDelete: "delete" },
        on(name, fn) { events[name] = fn; },
        onAccountSwitch(fn) { switched = fn; },
        onUnload(fn) { stop = fn; }
    });
    assert.equal(active, undefined);
    settings.cleanChannelNameEnabled = true;
    if (persisted) module.refresh();
    else change();
    return {
        save, events, stop, switched, updates, reads: () => reads, label: (id = channelId) => active?.render({ channelId: id }),
        disable() { settings.cleanChannelNameEnabled = false; change(); }
    };
}

test("startup refresh applies persisted settings after defaults were registered", async t => {
    const f = fixture(t, { persisted: true });
    assert.equal(f.label(), null);
    await setImmediate();
    assert.deepEqual(f.updates, [channelId]);
    assert.equal(f.label(), "dessin");
});

test("an initially cached null label recovers without another render after a busy cache or missing row", async t => {
    const f = fixture(t, {
        beforeRead(attempt, save) {
            if (attempt === 1) throw new Error("busy");
            save({ hidden: attempt === 2 });
        }
    });
    assert.equal(f.label(), null);
    await setImmediate();
    assert.equal(f.reads(), 3);
    assert.deepEqual(f.updates, [channelId]);
    assert.equal(f.label(), "dessin");
});

test("a partial batch retries only the channel still missing from the cache", async t => {
    const second = "300000000000000002";
    const batches = [];
    const f = fixture(t, {
        beforeRead(attempt, save, ids) {
            batches.push(ids);
            if (attempt === 2) save({ name: "🌊│mer" }, second);
        }
    });
    assert.equal(f.label(), null);
    assert.equal(f.label(second), null);
    await setImmediate();
    assert.deepEqual(batches, [[channelId, second], [second]]);
    assert.deepEqual(f.updates, [channelId, second]);
    assert.equal(f.label(second), "mer");
});

test("a missing foreground or a guild change during lookup never publishes stale results", async t => {
    let view = 0;
    const f = fixture(t, {
        place() {
            view++;
            if (view === 1) return {};
            return { currentUserId: owner, guildId: view === 3 ? owner : guild };
        },
        beforeRead(attempt, save) { if (attempt === 2) save({ name: "🎨│salon" }); }
    });
    assert.equal(f.label(), null);
    await setImmediate();
    assert.equal(f.reads(), 2);
    assert.deepEqual(f.updates, [channelId]);
    assert.equal(f.label(), "salon");
});

test("persistent cache failures stop after two retries and leave the original label intact", async t => {
    const delays = [];
    const f = fixture(t, {
        sleep: async ms => { delays.push(ms); },
        beforeRead() { throw new Error("busy"); }
    });
    assert.equal(f.label(), null);
    await setImmediate();
    assert.equal(f.reads(), 3);
    assert.deepEqual(delays, [16, 125, 500]);
    assert.deepEqual(f.updates, []);
});

for (const cancel of ["disable", "stop", "switched", "delete"]) {
    test(`a queued retry is cancelled on ${cancel}`, async t => {
        const timer = Promise.withResolvers();
        const f = fixture(t, {
            sleep: ms => ms === 16 ? Promise.resolve() : timer.promise,
            beforeRead(attempt) { if (attempt === 1) throw new Error("busy"); }
        });
        assert.equal(f.label(), null);
        await setImmediate();
        assert.equal(f.reads(), 1);
        if (cancel === "delete") f.events.delete({ id: channelId });
        else f[cancel]();
        timer.resolve();
        await setImmediate();
        assert.equal(f.reads(), 1);
        assert.deepEqual(f.updates, cancel === "delete" ? [undefined] : []);
    });
}

test("the native channel list renders a cached label, refreshes renamed rows and restores Discord on disable", async t => {
    const f = fixture(t);
    assert.equal(f.label(), null);
    assert.equal(f.label(), null);
    await setImmediate();
    assert.deepEqual(f.updates, [channelId]);
    assert.equal(f.label(), "dessin");
    assert.equal(f.reads(), 1);
    f.save({ name: "🎤|ʟᴀʙᴏ", type: 2 });
    f.events.update({ id: channelId });
    assert.equal(f.label(), null);
    await setImmediate();
    assert.equal(f.label(), "labo");
    f.disable();
    assert.equal(f.label(), undefined);
});

test("a rename before the cache commit retries only that channel and skips intermediate names", async t => {
    const name = "🎸│musique";
    const f = fixture(t, { beforeRead(attempt, save) {
        if (attempt === 3) save({ name: "🎨│temporaire" });
        if (attempt === 4) save({ name });
    } });
    f.label();
    await setImmediate();
    assert.equal(f.label(), "dessin");
    f.events.update({ id: channelId, name: "🎨│temporaire" });
    f.events.update({ id: channelId, name });
    assert.equal(f.label(), null);
    await setImmediate();
    assert.equal(f.reads(), 4);
    assert.equal(f.label(), "musique");
    assert.deepEqual(f.updates, Array(4).fill(channelId));
});

test("a rename without a matching cache record stays native and does not cross accounts", async t => {
    const f = fixture(t);
    f.events.update({ id: channelId, name: "🔑│privé" });
    f.label();
    await setImmediate();
    assert.deepEqual(f.updates, [channelId]);
    assert.equal(f.reads(), 3);
    f.switched();
    f.label();
    await setImmediate();
    assert.equal(f.label(), "dessin");
});

test("pending labels cannot cross account changes or survive deletion and unload", async t => {
    const f = fixture(t);
    f.label();
    f.switched();
    await setImmediate();
    assert.deepEqual(f.updates, []);
    f.save({ guild_id: owner });
    f.label();
    await setImmediate();
    assert.deepEqual(f.updates, []);
    f.save({ hidden: true });
    f.events.delete({ id: channelId });
    f.label();
    await setImmediate();
    assert.deepEqual(f.updates, [undefined]);
    f.save({});
    f.label();
    f.stop();
    await setImmediate();
    assert.equal(f.label(), undefined);
    assert.deepEqual(f.updates, [undefined]);
});
