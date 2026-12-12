/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerPinIcon } from "../pin-icon.mts";
import { registerSignature } from "../signature.mts";

test("the native pin indicator uses only the matching cached message", () => {
    let accessory;
    let definition;
    let updates = 0;
    const values = {};
    registerPinIcon({
        settings: { define(schema) {
            definition = schema.pinIconEnabled;
            values.pinIconEnabled = definition.default;
            return values;
        } },
        ui: {
            addMessageAccessory(options) {
                accessory = options;
                return { update() { updates++; } };
            }
        }
    });
    const id = "123456789012345678";
    const pinned = { id, pinned: true };
    assert.equal(accessory.placement, "header");
    assert.equal(accessory.render({ messageId: id, message: pinned }), undefined);
    values.pinIconEnabled = true;
    definition.onChange();
    assert.equal(updates, 1);
    assert.equal(accessory.render({ messageId: id, message: pinned }), "📌");
    assert.equal(accessory.render({ messageId: id, message: { ...pinned, pinned: false } }), undefined);
    assert.equal(accessory.render({ messageId: id, message: { ...pinned, id: "another" } }), undefined);
});

test("true desktop headers receive an SVG pin and revoke it on unload", () => {
    let accessory;
    let unload;
    let removals = 0;
    let updates = 0;
    const host = {
        settings: { define(schema) { return { pinIconEnabled: schema.pinIconEnabled.default }; } },
        ui: {
            isNativeDesktopMessageAccessory: true,
            addMessageAccessory(options) {
                accessory = options;
                return Object.assign(() => { removals++; }, { update() { updates++; } });
            }
        },
        onUnload(handler) { unload = handler; }
    };
    assert.equal(registerPinIcon(host, { enabled: true }), undefined);
    assert.equal(accessory, undefined);
    host.ui.supportsMessageAccessoryHeader = true;
    const pin = registerPinIcon(host, { enabled: true });
    const id = "123456789012345678";
    const selected = { messageId: id, message: { id, pinned: true } };
    const rendered = accessory.render(selected);
    assert.equal(rendered.text, "📌");
    assert.equal(rendered.icons.length, 1);
    assert.match(rendered.icons[0].svg, /<svg[\s\S]+<path/);
    const invalid = "99999999999999999999";
    assert.equal(accessory.render({ messageId: invalid, message: { id: invalid, pinned: true } }), undefined);
    unload();
    unload();
    pin.refresh();
    assert.equal(accessory.render(selected), undefined);
    assert.deepEqual({ removals, updates }, { removals: 1, updates: 0 });
});

test("Signature only appends configured text and keeps its pause tied to the active account", () => {
    const values = {};
    const updates = [];
    let button;
    let command;
    let changeAccount;
    let unload;
    const tool = registerSignature({
        settings: { define(schema) {
            for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
            return values;
        } },
        commands: { register(options) { command = options; } },
        ui: {
            addComposerButton(options) {
                button = options;
                return Object.assign(() => { button = undefined; }, { update(state) { updates.push(state.label); } });
            }
        },
        onAccountSwitch(handler) { changeAccount = handler; },
        onUnload(handler) { unload = handler; }
    });
    const user = { currentUserId: "123456789012345678", channelId: "123456789012345679" };
    const nextUser = { ...user, currentUserId: "123456789012345689" };
    tool.refresh();
    assert.equal(button, undefined);
    assert.equal(tool.transform("bonjour", user), "bonjour");
    values.signatureEnabled = true;
    tool.refresh();
    assert.equal(tool.transform("bonjour", user), "bonjour");
    values.signatureName = "Midnightcord";
    assert.equal(tool.transform("bonjour", user), "bonjour\n> Midnightcord");
    assert.equal(tool.transform("bonjour\n> Midnightcord", user), "bonjour\n> Midnightcord");
    const nearLimit = "a".repeat(1999);
    assert.equal(tool.transform(nearLimit, user), nearLimit);
    assert.equal(tool.transform("   ", user), "   ");
    assert.equal(tool.transform("bonjour"), "bonjour");

    button.onPress(user);
    assert.equal(tool.transform("bonjour", user), "bonjour");
    assert.equal(updates.at(-1), "Reprendre la signature");
    changeAccount(nextUser.currentUserId);
    button.onPress(user);
    assert.equal(tool.transform("bonjour", user), "bonjour");
    assert.equal(tool.transform("bonjour", nextUser), "bonjour\n> Midnightcord");

    const replies = [];
    command.execute("", { ...nextUser, options: { pause: true }, reply(text) { replies.push(text); } });
    assert.equal(tool.transform("bonjour", nextUser), "bonjour");
    assert.deepEqual(replies, ["Signature en pause."]);
    unload();
    assert.equal(tool.transform("bonjour", nextUser), "bonjour");
});

test("Signature restores Classic startup, icon and template preferences independently", () => {
    const values = {};
    const options = {};
    const user = { currentUserId: "123456789012345678", channelId: "123456789012345679" };
    const other = { ...user, currentUserId: "123456789012345680" };
    let activeButton;
    let command;
    let switchAccount;
    let unload;
    let kind = 0;
    const replies = [];
    const tool = registerSignature({
        settings: { define(schema) {
            for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
            Object.assign(options, schema);
            return values;
        } },
        commands: { register(spec) { command = spec; } },
        ui: { addComposerButton(spec) {
            kind++;
            activeButton = spec;
            return Object.assign(() => { activeButton = undefined; }, { update(patch) { Object.assign(spec, patch); } });
        } },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled: true, isEnabled: false, showIcon: false, name: "Signature Classic", textHeader: "" });
    const change = (key, value) => { values[key] = value; options[key].onChange(); };
    const run = (context, pause) => command.execute("", { ...context, options: { pause }, reply(value) { replies.push(value); } });
    tool.refresh();
    assert.equal(activeButton, undefined);
    assert.equal(tool.transform("bonjour", user), "bonjour");
    assert.equal(values.signatureActive, false);

    run(user, false);
    assert.equal(tool.transform("bonjour", user), "bonjour\nSignature Classic");
    assert.equal(activeButton, undefined);
    change("signatureShowIcon", true);
    assert.equal(activeButton.label, "Mettre la signature en pause");
    const stale = activeButton;
    change("signatureShowIcon", false);
    stale.onPress(user);
    assert.equal(tool.transform("bonjour", user), "bonjour\nSignature Classic");
    change("signatureShowIcon", true);
    assert.equal(kind, 2);

    switchAccount(other.currentUserId);
    assert.equal(activeButton.label, "Reprendre la signature");
    assert.equal(tool.transform("bonjour", other), "bonjour");
    stale.onPress(other);
    assert.equal(tool.transform("bonjour", other), "bonjour");
    activeButton.onPress(other);
    assert.equal(tool.transform("bonjour", other), "bonjour\nSignature Classic");
    assert.equal(tool.transform("bonjour", { ...other, channelId: `${user.channelId}\n` }), "bonjour");
    change("signatureActive", true);
    run(other, true);
    assert.equal(tool.transform("bonjour", other), "bonjour");
    switchAccount(user.currentUserId);
    assert.equal(tool.transform("bonjour", user), "bonjour\nSignature Classic");
    assert.deepEqual(replies, ["Signature active.", "Signature en pause."]);
    unload();
    assert.equal(activeButton, undefined);
});

test("Signature keeps the existing native fallbacks for absent or overlong Classic templates", () => {
    const user = { currentUserId: "123456789012345678", channelId: "123456789012345679" };
    const values = {};
    const tool = registerSignature({
        settings: { define(schema) {
            for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
            return values;
        } },
        ui: { addComposerButton: () => () => {} }
    }, { enabled: true, name: "x".repeat(257), textHeader: "x".repeat(33) });
    assert.equal(values.signatureName, "");
    assert.equal(values.signatureHeader, ">");
    assert.equal(tool.transform("bonjour", user), "bonjour");
    values.signatureName = "Titre local";
    assert.equal(tool.transform("bonjour", user), "bonjour\n> Titre local");
});
