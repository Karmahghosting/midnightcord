/*
 * Midnightcord port of the ReplyTimestamp plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerReplyTimestamp } from "../reply-timestamp.mts";

const messageId = "123456789012345679";
const originalId = "123456789012345678";
const channelId = "123456789012345680";
const timestamp = day => new Date(2026, 5, day, 9, 30).toISOString();
const reply = {
    id: messageId,
    channel_id: channelId,
    timestamp: new Date(2026, 5, 6, 10).toISOString(),
    type: 19,
    message_reference: { type: 0, message_id: originalId, channel_id: channelId },
    referenced_message: { id: originalId, channel_id: channelId, timestamp: timestamp(6) }
};

function fixture(defaults) {
    let setting;
    let accessory;
    let unload;
    let updates = 0;
    const settings = { replyTimestampEnabled: false };
    const module = registerReplyTimestamp({
        ui: {
            addMessageAccessory(options) {
                accessory = options;
                return { update() { updates++; } };
            }
        },
        settings: {
            define({ replyTimestampEnabled }) {
                setting = replyTimestampEnabled;
                settings.replyTimestampEnabled = setting.default;
                return settings;
            }
        },
        onUnload: cleanup => { unload = cleanup; }
    }, defaults);
    return { module, setting, settings, accessory, getUpdates: () => updates, unload };
}

test("renders a native timestamp in the reply header and redraws when enabled", () => {
    const { module, setting, settings, accessory, getUpdates, unload } = fixture();
    assert.match(module.description, /en-tête de la réponse/);
    assert.equal(accessory.placement, "header");
    assert.equal(accessory.render({ messageId, message: reply }), undefined);

    settings.replyTimestampEnabled = true;
    setting.onChange();
    assert.equal(getUpdates(), 1);
    assert.deepEqual(accessory.render({ messageId, message: reply }), {
        text: `Message cité · <t:${Date.parse(timestamp(6)) / 1000}:t>`, markup: true
    });
    const olderReply = {
        ...reply,
        message_reference: { ...reply.message_reference, type: undefined },
        referenced_message: { ...reply.referenced_message, timestamp: timestamp(3) }
    };
    assert.deepEqual(accessory.render({ messageId, message: olderReply }), {
        text: `Message cité · <t:${Date.parse(timestamp(3)) / 1000}:f>`, markup: true
    });

    unload();
    assert.equal(accessory.render({ messageId, message: reply }), undefined);
});

test("ignores cache misses, forwards, invalid references, and inconsistent times", () => {
    const { accessory } = fixture({ enabled: true });
    const unavailable = [
        undefined,
        { ...reply, id: originalId },
        { ...reply, type: 0 },
        { ...reply, message_reference: undefined },
        { ...reply, message_reference: { ...reply.message_reference, type: 1 } },
        { ...reply, message_reference: { ...reply.message_reference, message_id: `${originalId}\n` } },
        { ...reply, message_reference: { ...reply.message_reference, channel_id: originalId } },
        { ...reply, referenced_message: null },
        { ...reply, referenced_message: { ...reply.referenced_message, id: messageId } },
        { ...reply, referenced_message: { ...reply.referenced_message, channel_id: originalId } },
        { ...reply, referenced_message: { ...reply.referenced_message, timestamp: timestamp(7) } },
        { ...reply, referenced_message: { ...reply.referenced_message, timestamp: "2026-02-31T12:00:00Z" } },
        { ...reply, referenced_message: { ...reply.referenced_message, timestamp: "2026-01-02T09:30:00" } },
        { ...reply, timestamp: "yesterday" }
    ];
    for (const message of unavailable) assert.equal(accessory.render({ messageId, message }), undefined);
});

test("omits the module on hosts without public message accessories", () => {
    assert.equal(registerReplyTimestamp({ ui: {}, settings: { define: assert.fail } }), undefined);
});
