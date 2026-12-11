/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerCompactMode } from "../compact-mode.mts";
import { registerStealthMode } from "../stealth-mode.mts";

const context = { channelId: null, currentUserId: null, reply() {} };

function fixture(persisted = {}, { shortcut = true } = {}) {
    const buttons = new Set();
    const unloading = [];
    const shortcuts = new Set();
    const schemas = {};
    const settings = { ...persisted };
    const actions = [];

    function add(surface, options) {
        const button = { ...options, surface };
        buttons.add(button);
        return Object.assign(() => buttons.delete(button), { update: patch => Object.assign(button, patch) });
    }

    const rawUi = {
        addComposerButton(options) {
            assert.equal(this, rawUi);
            return add("composer", options);
        },
        addHeaderButton: options => add("header", options),
        addAccountButton: options => add("account", options),
        addServerListButton: options => add("servers", options),
        addMessageAction(options) {
            assert.equal(this, rawUi);
            actions.push(options);
        },
        choose: async () => 0
    };
    if (shortcut) rawUi.addShortcut = options => {
        if (shortcut === "throws") throw new Error("unsupported");
        shortcuts.add(options);
        return () => { shortcuts.delete(options); };
    };

    const host = {
        ui: rawUi,
        settings: {
            define(schema) {
                const accessors = {};
                Object.assign(schemas, schema);
                for (const [key, spec] of Object.entries(schema)) {
                    settings[key] ??= spec.default;
                    Object.defineProperty(accessors, key, {
                        get() { return settings[key]; },
                        set(value) {
                            settings[key] = value;
                            spec.onChange();
                        }
                    });
                }
                return accessors;
            }
        },
        onAccountSwitch() {},
        onUnload(callback) { unloading.push(callback); }
    };
    return {
        host, settings, schemas, buttons, shortcuts, actions,
        set(key, value) { settings[key] = value; schemas[key].onChange(); },
        labels: () => [...buttons].map(button => button.label),
        unload() { unloading.forEach(callback => callback()); }
    };
}

test("the original shortcut hides only Midnightcord-owned native buttons and works again to restore them", () => {
    const tool = fixture();
    const stealth = registerStealthMode(tool.host);
    tool.host.ui.addComposerButton({ icon: "foreign", label: "Bouton indépendant", onPress() {} });
    const pressed = [];
    for (const surface of ["Composer", "Header", "Account", "ServerList"]) {
        stealth.ui[`add${surface}Button`]({ icon: surface, label: surface, onPress: () => pressed.push(surface) });
    }
    let runs = 0;
    stealth.ui.addMessageAction({ label: "Outil de message", onPress: () => { runs++; } });
    stealth.refresh();
    const stale = [...tool.buttons].find(({ label }) => label === "Composer");
    stale.onPress(context);
    assert.deepEqual(pressed, ["Composer"]);
    const changes = [];
    const unsubscribe = stealth.onVisibilityChange(hidden => { changes.push(hidden); });
    const [shortcut] = tool.shortcuts;
    assert.deepEqual({ ...shortcut, run: undefined }, { key: "h", ctrl: true, shift: true, run: undefined });
    shortcut.run();
    stale.onPress(context);
    tool.actions[0].onPress();
    assert.deepEqual(tool.labels(), ["Bouton indépendant"]);
    assert.equal(runs, 1);
    assert.equal(stealth.isHidden(), true);
    assert.equal(tool.settings.stealthModeVisibility, "hidden");
    shortcut.run();
    assert.deepEqual(tool.labels(), ["Bouton indépendant", "Composer", "Header", "Account", "ServerList"]);
    stale.onPress(context);
    assert.deepEqual(pressed, ["Composer"]);
    assert.deepEqual(changes, [true, false]);
    unsubscribe();
    shortcut.run();
    assert.deepEqual(changes, [true, false]);
});

test("persisted hidden layout avoids flashing on startup and updates or removes hidden buttons", () => {
    const tool = fixture({ stealthModeVisibility: "hidden" });
    const stealth = registerStealthMode(tool.host);
    const update = stealth.ui.addComposerButton({ icon: "icon", label: "Before", tint: 0xff123456, onPress() {} });
    const remove = stealth.ui.addComposerButton({ icon: "icon", label: "Removed", onPress() {} });
    assert.deepEqual(tool.labels(), []);
    stealth.refresh();
    remove();
    update.update({ icon: "new icon", label: "Updated", tint: null });
    stealth.ui.addAccountButton({ icon: "later", label: "Later", onPress() {} });
    assert.deepEqual(tool.labels(), []);
    tool.set("stealthModeVisibility", "visible");
    const [first] = tool.buttons;
    assert.equal(first.icon, "new icon");
    assert.equal(first.tint, undefined);
    assert.deepEqual(tool.labels(), ["Updated", "Later"]);
});

test("the plugin's settings always allow recovery if the host offers no usable shortcut", () => {
    for (const shortcut of [false, "throws"]) {
        const tool = fixture({}, { shortcut });
        const stealth = registerStealthMode(tool.host);
        stealth.refresh();
        stealth.ui.addComposerButton({ icon: "backpack", label: "Backpack", onPress() {} });
        stealth.module.buttons[0].onPress();
        assert.deepEqual(tool.labels(), []);
        assert.equal(tool.shortcuts.size, 0);
        assert.equal(stealth.module.description.includes("Ctrl"), false);
        tool.set("stealthModeVisibility", "visible");
        assert.deepEqual(tool.labels(), ["Backpack"]);
    }
});

test("Backpack is hidden with the other buttons, and the Compact selection remains intact", () => {
    const tool = fixture();
    const stealth = registerStealthMode(tool.host);
    const compact = registerCompactMode({ ...tool.host, ui: stealth.ui });
    compact.ui.addComposerButton({ icon: "signature", label: "Signature", onPress() {} });
    stealth.ui.addComposerButton({ icon: "backpack", label: "Backpack", onPress() {} });
    stealth.refresh();
    compact.refresh();
    assert.deepEqual(tool.labels(), ["Signature", "Backpack"]);
    tool.set("compactModeLayout", "compact");
    assert.deepEqual(tool.labels(), ["Backpack"]);
    stealth.module.buttons[0].onPress();
    assert.deepEqual(tool.labels(), []);
    tool.set("stealthModeVisibility", "visible");
    assert.deepEqual(tool.labels(), ["Backpack"]);
    assert.equal(tool.settings.compactModeLayout, "compact");
    tool.set("compactModeLayout", "expanded");
    assert.deepEqual(tool.labels(), ["Backpack", "Signature"]);
});

test("unload releases only owned buttons and shortcut, and queued callbacks stay inert", () => {
    const tool = fixture();
    const stealth = registerStealthMode(tool.host);
    stealth.refresh();
    let pressed = 0;
    stealth.ui.addComposerButton({ icon: "owned", label: "Backpack", onPress: () => { pressed++; } });
    tool.host.ui.addHeaderButton({ icon: "foreign", label: "Other", onPress() {} });
    const [stale] = tool.buttons;
    const [shortcut] = tool.shortcuts;
    tool.unload();
    tool.unload();
    stale.onPress(context);
    shortcut.run();
    assert.deepEqual(tool.labels(), ["Other"]);
    assert.equal(pressed, 0);
    assert.equal(tool.shortcuts.size, 0);
    assert.equal(tool.settings.stealthModeVisibility, "visible");
    assert.equal(registerStealthMode({ ui: {} }), undefined);
});
