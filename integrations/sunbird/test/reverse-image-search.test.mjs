/*
 * Midnightcord port of the ReverseImageSearch plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerReverseImageSearch } from "../reverse-image-search.mts";

const image = "https://pictures.example.com/cat%20closeup.jpg";
const messageId = "123456789012345678";
const firstUser = "234567890123456789";
const secondUser = "345678901234567890";

function message(content = image, currentUserId = firstUser) {
    return { messageId, currentUserId, message: { id: messageId, content, embeds: [{ type: "image", url: content }] } };
}

function fixture(enabled = false) {
    const destinations = [];
    const selections = [];
    const state = { reverseImageSearchEnabled: enabled };
    let action;
    let update;
    let onAccountSwitch;
    let onUnload;
    let removed = 0;
    const host = {
        ui: {
            addMessageAction(options) {
                action = options;
                return () => { removed++; };
            },
            choose(options) { return new Promise(resolve => selections.push({ options, resolve })); },
            openUrl(url) { destinations.push(url); }
        },
        settings: {
            define({ reverseImageSearchEnabled }) {
                assert.equal(reverseImageSearchEnabled.default, enabled);
                update = reverseImageSearchEnabled.onChange;
                return state;
            }
        },
        onAccountSwitch(handler) { onAccountSwitch = handler; },
        onUnload(handler) { onUnload = handler; }
    };
    return {
        host, destinations, selections,
        get action() { return action; },
        get removed() { return removed; },
        setEnabled(value) { state.reverseImageSearchEnabled = value; update(); },
        onAccountSwitch(userId) { onAccountSwitch(userId); },
        onUnload() { onUnload(); }
    };
}

test("opens only the explicitly chosen engine with the encoded image address", async () => {
    const api = fixture();
    assert.ok(registerReverseImageSearch(api.host));
    assert.equal(api.action.visible(message()), false);
    api.action.onPress(message());
    assert.equal(api.selections.length, 0);

    api.setEnabled(true);
    assert.equal(api.action.visible(message()), true);
    api.action.onPress(message());
    api.action.onPress(message());
    assert.equal(api.selections.length, 1);
    assert.deepEqual(api.destinations, []);
    assert.ok(api.selections[0].options.title.includes("Transmettre l’adresse"));
    api.selections[0].resolve(api.selections[0].options.options.indexOf("TinEye"));
    await setImmediate();
    assert.deepEqual(api.destinations, [`https://www.tineye.com/search?url=${encodeURIComponent(image)}`]);

    api.action.onPress(message());
    api.selections[1].resolve(-1);
    await setImmediate();
    assert.equal(api.destinations.length, 1);
});

test("does not offer actions for signed, local, ambiguous or hidden images", () => {
    const api = fixture(true);
    registerReverseImageSearch(api.host, { enabled: true });
    const wrongEmbed = message();
    wrongEmbed.message.embeds = [{ type: "rich", image: { url: image } }];
    const wrongId = message();
    wrongId.message.id = secondUser;
    const suppressed = message();
    suppressed.message.flags = 4;
    const withoutEmbed = message();
    withoutEmbed.message.embeds = [];
    [
        wrongEmbed, wrongId, suppressed, withoutEmbed, message(image, null),
        message("https://cdn.discordapp.com/attachments/123/456/photo.jpg"),
        message("https://media.discordapp.net/external/opaque/photo.jpg"),
        message("https://pictures.example.com/photo.jpg?token=abc"),
        message("https://pictures.example.com/photo.jpg#secret"),
        message("https://images.local/photo.jpg"),
        message("https://192.168.10.2/photo.jpg"),
        message("https://person@pictures.example.com/photo.jpg"),
        message("http://pictures.example.com/photo.jpg"),
        message("extra " + image)
    ].forEach(context => {
        assert.equal(api.action.visible(context), false);
        api.action.onPress(context);
    });
    assert.deepEqual(api.selections, []);
});

test("discards selections after account change, disable and unload", async () => {
    const api = fixture(true);
    registerReverseImageSearch(api.host, { enabled: true });
    api.action.onPress(message());
    api.onAccountSwitch(secondUser);
    assert.equal(api.action.visible(message()), false);
    api.selections[0].resolve(0);
    await setImmediate();
    assert.deepEqual(api.destinations, []);

    const newMessage = message(image, secondUser);
    api.action.onPress(newMessage);
    api.setEnabled(false);
    api.setEnabled(true);
    api.selections[1].resolve(0);
    await setImmediate();
    assert.deepEqual(api.destinations, []);

    api.action.onPress(newMessage);
    api.onUnload();
    api.selections[2].resolve(0);
    await setImmediate();
    assert.deepEqual(api.destinations, []);
    assert.equal(api.removed, 1);
});

test("omits the module when the published browser opener is unavailable", () => {
    const { host } = fixture();
    delete host.ui.openUrl;
    assert.equal(registerReverseImageSearch(host), undefined);
});
