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
