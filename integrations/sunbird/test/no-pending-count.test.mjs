/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerNoPendingCount } from "../no-pending-count.mts";

function fixture(defaults, expose = () => {}) {
    const values = {};
    const calls = [];
    let definition;
    let unload;
    const host = {
        settings: { define(schema) {
            definition = schema;
            for (const [name, spec] of Object.entries(schema)) values[name] = spec.default;
            return values;
        } },
        ui: {
            hideCount(count) {
                calls.push(["hide", count]);
                return () => { calls.push(["restore", count]); };
            }
        },
        onUnload(cleanup) { unload = cleanup; }
    };
    expose(host);
    const module = registerNoPendingCount(host, defaults);
    return {
        module, values, calls,
        change(name, value) { values[name] = value; definition[name].onChange(value); },
        unload() { unload(); }
    };
}

test("uses independent opt-in counts and restores each on disable or unload", () => {
    const f = fixture();
    f.module.refresh();
    assert.deepEqual(f.calls, []);
    f.change("noPendingCountMessageRequests", false);
    f.change("noPendingCountEnabled", true);
    f.module.refresh();
    f.change("noPendingCountMessageRequests", true);
    f.change("noPendingCountEnabled", false);
    f.change("noPendingCountEnabled", true);
    f.unload();
    f.module.refresh();
    assert.deepEqual(f.calls, [
        ["hide", "friendRequests"], ["hide", "messageRequests"],
        ["restore", "friendRequests"], ["restore", "messageRequests"],
        ["hide", "friendRequests"], ["hide", "messageRequests"],
        ["restore", "friendRequests"], ["restore", "messageRequests"]
    ]);
});

test("reads imported activation on start and requires the documented hook and cleanup", () => {
    const f = fixture({ enabled: true });
    f.module.refresh();
    assert.deepEqual(f.calls, [["hide", "friendRequests"], ["hide", "messageRequests"]]);
    assert.equal(fixture({}, host => { delete host.ui.hideCount; }).module, undefined);
    assert.equal(fixture({}, host => { delete host.onUnload; }).module, undefined);
});

test("keeps the other badge working when the host cannot hide one counter", () => {
    const f = fixture({ enabled: true }, host => {
        const hideCount = host.ui.hideCount;
        host.ui.hideCount = count => {
            if (count === "friendRequests") throw new Error("unavailable");
            return hideCount(count);
        };
    });
    f.module.refresh();
    f.unload();
    assert.deepEqual(f.calls, [["hide", "messageRequests"], ["restore", "messageRequests"]]);
});
