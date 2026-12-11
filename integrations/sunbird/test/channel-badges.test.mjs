/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerChannelBadges } from "../channel-badges.mts";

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
        module, requests, timers, instances,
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
    assert.equal(f.render(voice), null);
    assert.equal(f.render(thread), null);
    assert.equal(f.render(voice), null);
    assert.equal(f.render(absent), null);
    await setImmediate();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.requests[0].ids, [voice, thread, absent]);
    assert.match(f.requests[0].sql, /FROM channels WHERE k IN \(\?,\?,\?\)$/u);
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
