/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerChannelBadges } from "../channel-badges.mts";
import preferencesModule from "../preferences.ts";

const voice = "111222333444555666";
const thread = "222333444555666777";
const absent = "333444555666777888";
const account = "777888999111222333";

function fixture(defaults, configure = () => {}) {
    let definition;
    let switchAccount;
    let unload;
    const values = {};
    const requests = [];
    const timers = [];
    const instances = [];
    const host = {
        platform: "windows",
        settings: {
            define(schema) {
                definition = schema;
                for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
                return values;
            }
        },
        ui: {
            addChannelDecoration(options) {
                const instance = { ...options, updates: [], removed: false };
                instances.push(instance);
                return Object.assign(() => { instance.removed = true; }, {
                    update(id) { instance.updates.push(id); }
                });
            }
        },
        stores: {
            sql(sql, ...ids) {
                return new Promise((resolve, reject) => requests.push({ sql, ids, resolve, reject }));
            }
        },
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    configure(host);
    const module = registerChannelBadges(host, defaults);
    return {
        module, requests, timers, instances, values,
        render(id) { return instances.at(-1)?.render({ channelId: id }); },
        change(key, value) { values[key] = value; definition[key].onChange(); },
        switchAccount(id) { switchAccount(id); },
        unload() { unload(); }
    };
}

test("batches valid visible IDs, chooses the native badge priority, and retains missing results", async () => {
    const f = fixture();
    f.module.refresh();
    assert.deepEqual(f.instances, []);
    f.change("channelBadgesEnabled", true);
    assert.equal(f.instances[0].side, "end");
    assert.equal(f.render("invalid-channel"), null);
    assert.equal(f.render(voice + "\n"), null);
    assert.equal(f.render(voice), null);
    assert.equal(f.render(thread), null);
    assert.equal(f.render(voice), null);
    assert.equal(f.render(absent), null);
    await setImmediate();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.requests[0].ids, [voice, thread, absent]);
    assert.match(f.requests[0].sql, /WITH requested\(id\) AS \(VALUES \(\?\),\(\?\),\(\?\)\)/u);
    f.requests[0].resolve([
        { id: voice, kind: 2, locked: 1 },
        { id: thread, kind: 11, nsfw: 1, archived: 1 },
        { id: account, kind: 15 }
    ]);
    await setImmediate();
    assert.equal(f.render(voice), "Vocal");
    assert.equal(f.render(thread), "Verrouillé / archivé · NSFW · Fil");
    assert.equal(f.render(absent), null);
    assert.equal(f.requests.length, 1);

    f.change("channelBadgesOneBadgePerChannel", true);
    assert.equal(f.render(thread), "Verrouillé / archivé");
    f.change("channelBadgesShowLocked", false);
    assert.equal(f.render(thread), "NSFW");
    f.change("channelBadgesShowNsfw", false);
    assert.equal(f.render(thread), "Fil");
    assert.equal(f.requests.length, 1);
    f.unload();
    assert.equal(f.instances[0].removed, true);
});

test("clears cached state across accounts, drops old work and limits subsequent reads to the active account", async () => {
    const f = fixture({ enabled: true });
    f.module.refresh();
    f.render(thread);
    await setImmediate();
    f.switchAccount(account);
    assert.equal(f.render(thread), null);
    f.requests[0].resolve([{ id: thread, kind: 11 }]);
    await setImmediate();
    assert.equal(f.render(thread), null);
    assert.deepEqual(f.requests[1].ids, [thread, account]);
    assert.match(f.requests[1].sql, /FROM meta WHERE k = 'me'.* = \?\)/u);

    f.requests[1].resolve([{ id: thread, kind: 15 }]);
    await setImmediate();
    assert.equal(f.render(thread), "Forum");
    assert.equal(f.timers[0].ms, 60_000);
    f.timers[0].resolve();
    await setImmediate();
    assert.equal(f.instances[0].updates.at(-1), undefined);
    f.render(thread);
    await setImmediate();
    assert.equal(f.requests.length, 3);
    f.change("channelBadgesEnabled", false);
    f.requests[2].reject(new Error("cached protocol error"));
    await setImmediate();
    assert.equal(f.instances[0].removed, true);
    assert.equal(f.render(thread), null);
});

test("short-circuits on host platforms without native channel decoration and without the public read-only cache API", () => {
    assert.equal(fixture({}, host => { host.platform = "linux"; }).module, undefined);
    assert.equal(fixture({}, host => { delete host.stores; }).module, undefined);
    assert.equal(fixture({}, host => { delete host.onAccountSwitch; }).module, undefined);
});

test("the Classic channel type switches gate badges and redraw live without querying again", async () => {
    const { readSunbirdPreferencesFromObject } = preferencesModule;
    const { ChannelBadges } = readSunbirdPreferencesFromObject({ plugins: {
        ChannelBadges: { enabled: true, showVoiceBadge: false, showPublicThreadBadge: false, showNSFWBadge: true, showRulesBadge: false }
    } }, { preserveMissing: true });
    assert.deepEqual(ChannelBadges, { enabled: true, showVoiceBadge: false, showPublicThreadBadge: false, showNSFWBadge: true });
    const f = fixture(ChannelBadges);
    f.module.refresh();
    assert.equal(f.values.channelBadgesShowVoice, false);
    assert.equal(f.values.channelBadgesShowPublicThread, false);
    assert.equal(f.values.channelBadgesShowPrivateThread, true);
    f.render(voice);
    f.render(thread);
    await setImmediate();
    f.requests[0].resolve([{ id: voice, kind: 2 }, { id: thread, kind: 11, nsfw: 1, locked: 1 }]);
    await setImmediate();
    assert.equal(f.render(voice), null);
    assert.equal(f.render(thread), null);
    f.change("channelBadgesShowVoice", true);
    f.change("channelBadgesShowPublicThread", true);
    assert.equal(f.render(voice), "Vocal");
    assert.equal(f.render(thread), "Verrouillé / archivé · NSFW · Fil");
    assert.equal(f.requests.length, 1);
});

test("the foreground SDK guard binds the first SQL read and rejects a late response from another account", async () => {
    let active = null;
    const f = fixture({ enabled: true }, host => {
        host.ui.currentPlace = () => ({ channelId: null, guildId: null, currentUserId: active });
    });
    f.module.refresh();
    assert.equal(f.render(voice), null);
    await setImmediate();
    assert.equal(f.requests.length, 0);
    active = account;
    f.render(voice);
    await setImmediate();
    assert.deepEqual(f.requests[0].ids, [voice, account]);
    active = "777888999111222334";
    f.requests[0].resolve([{ id: voice, kind: 2 }]);
    await setImmediate();
    assert.equal(f.render(voice), null);
    await setImmediate();
    assert.deepEqual(f.requests[1].ids, [voice, active]);
    f.requests[1].resolve([{ id: voice, kind: 2 }]);
    await setImmediate();
    assert.equal(f.render(voice), "Vocal");
    active = account;
    assert.equal(f.render(voice), null);
    f.unload();
});

const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));
test("SQLite resolves the native padded keys alongside legacy rows and handles bad JSON independently", { skip: !DatabaseSync }, async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT)");
    db.prepare("INSERT INTO meta VALUES (?,?)").run("me", JSON.stringify({ id: account }));
    const guild = "123456789012345678";
    const padded = id => guild.padStart(20, "0") + ":" + id.padStart(20, "0");
    const insert = db.prepare("INSERT INTO channels VALUES (?,?)");
    insert.run(voice, JSON.stringify({ type: 0 }));
    insert.run(padded(voice), JSON.stringify({ type: 2 }));
    insert.run(thread, JSON.stringify({ type: 11, nsfw: true, thread_metadata: { archived: true } }));
    insert.run(padded(absent), "{");
    const f = fixture({ enabled: true }, host => {
        host.stores.sql = async (sql, ...ids) => db.prepare(sql).all(...ids);
    });
    f.module.refresh();
    f.switchAccount(account);
    f.render(voice);
    f.render(thread);
    f.render(absent);
    await setImmediate();
    assert.equal(f.render(voice), "Vocal");
    assert.equal(f.render(thread), "Verrouillé / archivé · NSFW · Fil");
    assert.equal(f.render(absent), null);
    f.switchAccount("777888999111222334");
    f.render(voice);
    await setImmediate();
    assert.equal(f.render(voice), null);
});
