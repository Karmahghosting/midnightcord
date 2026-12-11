/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerServerListIndicators } from "../server-list-indicators.mts";

function fixture(defaults, configure = () => {}) {
    let definitions;
    let unload;
    let switchAccount;
    const values = {};
    const reads = [];
    const timers = [];
    const buttons = [];

    function read(kind) {
        return new Promise((resolve, reject) => reads.push({ kind, resolve, reject }));
    }

    const host = {
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
                return values;
            }
        },
        ui: {
            addServerListButton({ label, onPress }) {
                const button = { label, onPress, removed: false, updates: [] };
                buttons.push(button);
                return Object.assign(() => { button.removed = true; }, {
                    update(patch) { button.updates.push(patch.label); button.label = patch.label; }
                });
            }
        },
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); },
        getOnlineFriendCount() { return read("friends"); },
        getServerCount() { return read("servers"); },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };

    configure(host);
    const module = registerServerListIndicators(host, defaults);
    return {
        module, values, reads, timers, buttons,
        change(key, value) { values[key] = value; definitions[key].onChange(); },
        switchAccount() { switchAccount("331155443322118877"); },
        unload() { unload(); }
    };
}

test("mounts an opt-in server rail indicator and refreshes the selected count on press and every 30 seconds", async () => {
    const f = fixture({ mode: 1 });
    f.module.refresh();
    assert.deepEqual(f.buttons, []);
    assert.deepEqual(f.reads, []);
    assert.equal(f.values.serverListIndicatorsMode, "servers");

    f.change("serverListIndicatorsEnabled", true);
    assert.equal(f.buttons[0].label, "… serveurs");
    assert.deepEqual(f.reads.map(read => read.kind), ["servers"]);
    f.reads[0].resolve(1);
    await setImmediate();
    assert.equal(f.buttons[0].label, "1 serveur");
    assert.equal(f.timers[0].ms, 30_000);

    f.buttons[0].onPress();
    f.buttons[0].onPress();
    assert.equal(f.reads.length, 2);
    f.reads[1].resolve(0);
    await setImmediate();
    assert.equal(f.buttons[0].label, "0 serveurs");

    f.timers[0].resolve();
    await setImmediate();
    assert.equal(f.reads.length, 3);
    f.reads[2].reject(new Error("a private fixture string"));
    await setImmediate();
    assert.equal(f.buttons[0].label, "? serveurs");
    assert.equal(f.timers.length, 2);
    f.unload();
    assert.equal(f.buttons[0].removed, true);
    f.timers[1].resolve();
    f.buttons[0].onPress();
    await setImmediate();
    assert.equal(f.reads.length, 3);
});

test("suppresses stale counts after account switch, then switches mode without remounting", async () => {
    const f = fixture({ enabled: true, mode: 3 });
    f.module.refresh();
    assert.deepEqual(f.reads.map(read => read.kind), ["friends", "servers"]);
    f.switchAccount();
    f.reads[0].resolve(842);
    f.reads[1].resolve(703);
    await setImmediate();
    assert.equal(f.buttons[0].label, "… en ligne\n… serveurs");
    assert.deepEqual(f.reads.map(read => read.kind), ["friends", "servers", "friends", "servers"]);
    f.reads[2].resolve(3);
    f.reads[3].resolve(null);
    await setImmediate();
    assert.equal(f.buttons[0].label, "3 en ligne\n? serveurs");

    f.change("serverListIndicatorsMode", "friends");
    assert.equal(f.buttons.length, 1);
    assert.equal(f.buttons[0].label, "… en ligne");
    assert.equal(f.reads[4].kind, "friends");
    f.change("serverListIndicatorsEnabled", false);
    f.reads[4].resolve(218);
    await setImmediate();
    assert.equal(f.buttons[0].removed, true);
    assert.equal(f.buttons[0].label, "… en ligne");
    assert.equal(f.timers.length, 1);
    f.unload();
});

test("requires narrow local reads, native rail support and account cleanup", () => {
    assert.equal(fixture({}, host => { delete host.getServerCount; }).module, undefined);
    assert.equal(fixture({}, host => { delete host.ui.addServerListButton; }).module, undefined);
    assert.equal(fixture({}, host => { delete host.onAccountSwitch; }).module, undefined);
    assert.equal(fixture({}, host => { delete host.onUnload; }).module, undefined);
});
