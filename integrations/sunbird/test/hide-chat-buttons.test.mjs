/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerHideChatButtons } from "../hide-chat-buttons.mts";

const context = { channelId: null, currentUserId: null, reply() {} };
const show = "Afficher les boutons du composeur";
const hide = "Masquer les boutons du composeur";

function fixture({ defaults = {}, persisted = {} } = {}) {
    const buttons = new Set();
    const registered = [];
    const settings = { ...persisted };
    let schema;
    let unload;

    function add(surface, options) {
        const button = { ...options, surface };
        buttons.add(button);
        registered.push(button);
        return Object.assign(() => buttons.delete(button), { update: patch => Object.assign(button, patch) });
    }

    const ui = {
        addComposerButton(options) {
            assert.equal(this, ui);
            return add("composer", options);
        },
        addHeaderButton(options) {
            assert.equal(this, ui);
            return add("header", options);
        },
        addAccountButton: options => add("account", options)
    };
    const host = {
        ui,
        settings: {
            define(definitions) {
                schema = definitions;
                for (const [key, spec] of Object.entries(definitions)) {
                    assert.equal(spec.type, "switch");
                    settings[key] ??= spec.default;
                }
                return settings;
            }
        },
        onUnload(callback) { unload = callback; }
    };
    const tool = registerHideChatButtons(host, defaults);
    return {
        host, tool, settings, registered, unload,
        set(key, value) { settings[key] = value; schema[key].onChange(); },
        find(label) { return [...buttons].find(button => button.label === label); },
        labels() { return [...buttons].map(button => button.label); }
    };
}

test("enabling the eye collapses only the composer modules and leaves the Backpack entry accessible", () => {
    const { host, tool, settings, set, labels, find } = fixture();
    let signatureRuns = 0;
    let backpackOpens = 0;
    tool.ui.addComposerButton({ icon: "signature", label: "Signature", onPress: () => { signatureRuns++; } });
    tool.ui.addHeaderButton({ icon: "header", label: "En-tête", onPress() {} });
    tool.ui.addAccountButton({ icon: "account", label: "Compte", onPress() {} });
    host.ui.addComposerButton({ icon: "backpack", label: "Backpack", onPress: () => { backpackOpens++; } });
    tool.refresh();
    assert.deepEqual(labels(), ["En-tête", "Compte", "Backpack", "Signature"]);
    const stale = find("Signature");
    stale.onPress(context);
    set("hideChatButtonsEnabled", true);
    assert.deepEqual(labels(), ["En-tête", "Compte", "Backpack", show]);
    stale.onPress(context);
    find("Backpack").onPress(context);
    assert.equal(backpackOpens, 1);
    assert.equal(signatureRuns, 1);
    find(show).onPress(context);
    assert.deepEqual(labels(), ["En-tête", "Compte", "Backpack", hide, "Signature"]);
    find("Signature").onPress(context);
    assert.equal(signatureRuns, 2);
    assert.equal(settings.hideChatButtonsOpen, false);
    const staleToggle = find(hide);
    set("hideChatButtonsEnabled", false);
    staleToggle.onPress(context);
    assert.deepEqual(labels(), ["En-tête", "Compte", "Backpack", "Signature"]);
});

test("uses the persisted starting visibility and changes red tint only while open", () => {
    const { tool, registered, set, labels, find } = fixture({
        defaults: { open: true },
        persisted: { hideChatButtonsEnabled: true, hideChatButtonsOpen: false, hideChatButtonsColor: true }
    });
    tool.ui.addComposerButton({ icon: "signature", label: "Signature", onPress() {} });
    assert.deepEqual(registered, []);
    tool.refresh();
    const eye = find(show);
    const icon = eye.icon;
    assert.deepEqual(labels(), [show]);
    assert.equal(eye.tint, undefined);
    eye.onPress(context);
    assert.equal(eye.label, hide);
    assert.equal(eye.tint, 0xffc32a32);
    assert.notEqual(eye.icon, icon);
    set("hideChatButtonsColor", false);
    assert.equal(eye.label, hide);
    assert.equal(eye.tint, null);
    set("hideChatButtonsOpen", true);
    set("hideChatButtonsOpen", false);
    assert.deepEqual(labels(), [show]);
    assert.equal(eye.icon, icon);
});

test("tracks mutations while hidden and removes the toggle when the group has no tools", () => {
    const { tool, labels, find } = fixture({ defaults: { enabled: true } });
    tool.refresh();
    assert.deepEqual(labels(), []);
    const first = tool.ui.addComposerButton({ icon: "old", label: "Old", tint: 0xff111111, onPress() {} });
    const second = tool.ui.addComposerButton({ icon: "second", label: "Second", onPress() {} });
    first.update({ icon: "new", label: "Updated", tint: null });
    second();
    assert.deepEqual(labels(), [show]);
    find(show).onPress(context);
    assert.deepEqual(labels(), [hide, "Updated"]);
    assert.equal(find("Updated").icon, "new");
    assert.equal(find("Updated").tint, undefined);
    first();
    first();
    assert.deepEqual(labels(), []);
});

test("unload releases managed elements and preserves the other surfaces", () => {
    const { host, tool, labels, find, unload } = fixture({ defaults: { enabled: true, open: true, color: true } });
    let pressed = 0;
    tool.ui.addComposerButton({ icon: "owned", label: "Managed", onPress: () => { pressed++; } });
    host.ui.addComposerButton({ icon: "other", label: "Backpack", onPress() {} });
    tool.ui.addHeaderButton({ icon: "header", label: "Header", onPress() {} });
    tool.refresh();
    const old = find("Managed");
    const oldToggle = find(hide);
    assert.equal(oldToggle.tint, 0xffc32a32);
    unload();
    unload();
    old.onPress(context);
    oldToggle.onPress(context);
    tool.refresh();
    assert.equal(pressed, 0);
    assert.deepEqual(labels(), ["Backpack", "Header"]);
    assert.equal(registerHideChatButtons({ ui: {} }), undefined);
});
