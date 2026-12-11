/*
 * Midnightcord port of the DisableCallIdle plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerDisableCallIdle } from "../disable-call-idle.mts";

function fixture() {
    const applied = [];
    const released = [];
    const settings = { disableCallIdleEnabled: false };
    let setting;
    let unload;
    const host = {
        ui: {
            disableCallIdle(timer) {
                applied.push(timer);
                return () => { released.push(timer); };
            }
        },
        settings: {
            define({ disableCallIdleEnabled }) {
                setting = disableCallIdleEnabled;
                settings.disableCallIdleEnabled = setting.default;
                return settings;
            }
        },
        onUnload: cleanup => { unload = cleanup; }
    };
    return { host, applied, released, settings, change: () => setting.onChange(), unload: () => unload() };
}

test("opts in to both Discord idle timers and releases them on disable or unload", () => {
    const { host, applied, released, settings, change, unload } = fixture();
    const module = registerDisableCallIdle(host);
    module.refresh();
    assert.deepEqual(applied, []);
    settings.disableCallIdleEnabled = true;
    change();
    module.refresh();
    assert.deepEqual(applied, ["dmCall", "guildAfk"]);
    settings.disableCallIdleEnabled = false;
    change();
    change();
    assert.deepEqual(released, ["dmCall", "guildAfk"]);
    settings.disableCallIdleEnabled = true;
    change();
    unload();
    module.refresh();
    assert.deepEqual(applied, ["dmCall", "guildAfk", "dmCall", "guildAfk"]);
    assert.deepEqual(released, applied);
});

test("applies restored opt-in after settings initialization and isolates per-timer failures", () => {
    const { host, applied, released, unload } = fixture();
    const disable = host.ui.disableCallIdle;
    let fail = true;
    host.ui.disableCallIdle = timer => {
        if (timer === "guildAfk" && fail) throw new Error("Unavailable on this test build");
        const remove = disable(timer);
        return () => {
            remove();
            if (timer === "dmCall") throw new Error("Fixture removal error");
        };
    };
    const module = registerDisableCallIdle(host, { enabled: true });
    assert.deepEqual(applied, []);
    module.refresh();
    assert.deepEqual(applied, ["dmCall"]);
    fail = false;
    module.refresh();
    assert.deepEqual(applied, ["dmCall", "guildAfk"]);
    assert.doesNotThrow(unload);
    assert.deepEqual(released, ["dmCall", "guildAfk"]);
});

test("skips hosts without the public control or unload callback", () => {
    const { host } = fixture();
    host.settings.define = assert.fail;
    assert.equal(registerDisableCallIdle({ ...host, onUnload: undefined }), undefined);
    assert.equal(registerDisableCallIdle({ ...host, ui: {} }), undefined);
});
