/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerDeclutter } from "../declutter.mts";

function fixture(defaults, { platform = "windows", failOnce } = {}) {
    let definitions;
    let cleanup;
    const active = new Set();
    const calls = [];
    const settings = {};
    const host = {
        platform,
        ui: {
            hide(target) {
                calls.push(["hide", target]);
                if (target === failOnce) {
                    failOnce = undefined;
                    throw new Error("this view is temporarily unsupported");
                }
                assert.ok(!active.has(target));
                active.add(target);
                return () => {
                    assert.ok(active.delete(target));
                    calls.push(["restore", target]);
                };
            }
        },
        settings: {
            define(schema) {
                definitions = schema;
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        onUnload(handler) { cleanup = handler; }
    };
    const module = registerDeclutter(host, defaults);
    return {
        module, active, calls,
        set(key, value) {
            settings[key] = value;
            definitions[key].onChange();
        },
        unload() { cleanup(); }
    };
}

test("Declutter requires desktop with the documented hide API and unload cleanup", () => {
    assert.equal(registerDeclutter({ platform: "windows", ui: {} }), undefined);
    assert.equal(registerDeclutter({ platform: "windows", ui: { hide() {} } }), undefined);
    assert.equal(fixture({ enabled: true }, { platform: "android" }).module, undefined);
    assert.equal(fixture({ enabled: true }, { platform: "ios" }).module, undefined);
    assert.ok(fixture(undefined, { platform: "linux" }).module);
    assert.ok(fixture(undefined, { platform: "macos" }).module);
});

test("opt-in mode preserves classic option defaults and applies changes without duplicates", () => {
    const tool = fixture();
    tool.module.refresh();
    assert.deepEqual(tool.calls, []);
    tool.set("declutterEnabled", true);
    tool.module.refresh();
    assert.deepEqual(tool.calls, [["hide", "composer.gift"]]);

    tool.set("declutterRemoveShopAboveDms", true);
    tool.set("declutterRemoveQuestsAboveDms", true);
    assert.deepEqual([...tool.active], ["composer.gift", "dm.nitro", "dm.shop", "dm.quests"]);
    tool.set("declutterRemoveShopAboveDms", false);
    assert.deepEqual([...tool.active], ["composer.gift", "dm.quests"]);
    tool.set("declutterEnabled", false);
    assert.equal(tool.active.size, 0);
    assert.deepEqual(tool.calls.filter(([kind]) => kind === "restore").map(([, target]) => target),
        ["dm.nitro", "dm.shop", "composer.gift", "dm.quests"]);
});

test("persisted settings are read on refresh and plugin unload restores only its own active changes", () => {
    const tool = fixture({ enabled: true, removeGiftButton: false, removeShopAboveDms: true, removeQuestsAboveDms: true });
    assert.equal(tool.active.size, 0);
    tool.module.refresh();
    assert.deepEqual([...tool.active], ["dm.nitro", "dm.shop", "dm.quests"]);
    tool.unload();
    tool.module.refresh();
    tool.set("declutterRemoveGiftButton", true);
    tool.unload();
    assert.equal(tool.active.size, 0);
    assert.deepEqual(tool.calls.filter(([kind]) => kind === "restore").map(([, target]) => target),
        ["dm.nitro", "dm.shop", "dm.quests"]);
});

test("one unavailable native view does not block the rest and can be retried", () => {
    const tool = fixture({ enabled: true, removeShopAboveDms: true }, { failOnce: "dm.nitro" });
    tool.module.refresh();
    assert.deepEqual([...tool.active], ["composer.gift", "dm.shop"]);
    tool.module.refresh();
    assert.deepEqual([...tool.active], ["composer.gift", "dm.shop", "dm.nitro"]);
    tool.unload();
    assert.equal(tool.active.size, 0);
});
