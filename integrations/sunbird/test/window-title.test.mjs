/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import preferencesModule from "../preferences.ts";
import { isWindowCaptionBrand } from "../window-title-options.mjs";
import { registerWindowTitle } from "../window-title.mts";

const { readSunbirdPreferencesFromObject } = preferencesModule;

function fixture(applyBrand = async () => true) {
    let definitions;
    let unload;
    const calls = [];
    const values = {};
    const host = {
        platform: "windows",
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
                return values;
            }
        },
        ui: {
            setWindowCaptionBrand(brand) {
                assert.equal(this, host.ui);
                calls.push(brand);
                return applyBrand(brand);
            }
        },
        onUnload(handler) { unload = handler; }
    };
    return {
        host, calls, values,
        change(key, value) {
            values[key] = value;
            return definitions[key].onChange();
        },
        unload() { unload(); }
    };
}

test("changes the native window brand only when enabled and restores it when cleared or disabled", async () => {
    const tool = fixture();
    const module = registerWindowTitle(tool.host, { title: "Clair de lune" });
    assert.equal(module.enabledSetting, "titleEnabled");
    await module.refresh();
    assert.deepEqual(tool.calls, []);
    await tool.change("titleEnabled", true);
    await tool.change("titleWindowBrand", "  Midnightcord  ");
    await tool.change("titleWindowBrand", "line\nbreak");
    await tool.change("titleWindowBrand", " ");
    await tool.change("titleWindowBrand", "Midnightcord");
    await tool.change("titleEnabled", false);
    assert.deepEqual(tool.calls, ["Clair de lune", "Midnightcord", null, "Midnightcord", null]);
});

test("serializes native calls and applies only the final value while an update is pending", async () => {
    const native = Promise.withResolvers();
    const tool = fixture(brand => brand === "A" ? native.promise : Promise.resolve(true));
    const module = registerWindowTitle(tool.host, { enabled: true, title: "A" });
    const pending = module.refresh();
    await Promise.resolve();
    assert.deepEqual(tool.calls, ["A"]);
    tool.change("titleWindowBrand", "B");
    tool.change("titleWindowBrand", "C");
    native.resolve(true);
    await pending;
    assert.deepEqual(tool.calls, ["A", "C"]);
});

test("never issues another native call after unload, even if an earlier update completes later", async () => {
    const native = Promise.withResolvers();
    const tool = fixture(() => native.promise);
    const module = registerWindowTitle(tool.host, { enabled: true });
    const pending = module.refresh();
    await Promise.resolve();
    tool.change("titleWindowBrand", "Nouveau nom");
    tool.unload();
    native.resolve(true);
    await pending;
    await module.refresh();
    assert.deepEqual(tool.calls, ["Equicord"]);
});

test("recovers from a rejected update at the next explicit refresh", async () => {
    let attempts = 0;
    const tool = fixture(async () => {
        if (++attempts === 1) throw Error("No recognized Discord window at initialization");
        return true;
    });
    const module = registerWindowTitle(tool.host, { enabled: true, title: "A" });
    await module.refresh();
    await module.refresh();
    await module.refresh();
    assert.deepEqual(tool.calls, ["A", "A"]);
});

test("reapplies the active caption after native navigation and stops checking on disable", async () => {
    const waits = [];
    const tool = fixture();
    tool.host.sleep = milliseconds => {
        assert.ok(milliseconds >= 2000);
        const tick = Promise.withResolvers();
        waits.push(tick);
        return tick.promise;
    };
    const module = registerWindowTitle(tool.host, { enabled: true, title: "Lune" });
    await module.refresh();
    assert.deepEqual(tool.calls, ["Lune"]);
    assert.equal(waits.length, 1);
    waits[0].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(tool.calls, ["Lune", "Lune"]);
    assert.equal(waits.length, 2);

    await tool.change("titleEnabled", false);
    waits[1].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(tool.calls, ["Lune", "Lune", null]);
    assert.equal(waits.length, 2);
});

test("imports valid Classic title settings and rejects malformed native inputs", async () => {
    const tool = fixture();
    const preferences = readSunbirdPreferencesFromObject({ plugins: { Title: { enabled: true, title: "Lune 🌙" } } });
    assert.deepEqual(preferences, { Title: { enabled: true, title: "Lune 🌙" } });
    await registerWindowTitle(tool.host, preferences.Title).refresh();
    assert.deepEqual(tool.calls, ["Lune 🌙"]);
    for (const invalid of ["nul\0", "bidi\u202e", "surrogate\ud800", "Lune - Discord", "🌙".repeat(33)]) {
        assert.equal(isWindowCaptionBrand(invalid), false);
        assert.deepEqual(readSunbirdPreferencesFromObject({ plugins: { Title: { title: invalid } } }), {});
    }
});

test("omits Windows-only settings when the native host does not provide the caption method", () => {
    const { host } = fixture();
    host.settings.define = assert.fail;
    assert.equal(registerWindowTitle({ ...host, ui: {} }), undefined);
    assert.equal(registerWindowTitle({ ...host, platform: "linux" }), undefined);
});
