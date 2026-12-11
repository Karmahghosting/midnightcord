/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { transform } from "esbuild";

const source = await readFile(new URL("../normalize-message-links.mts", import.meta.url), "utf8");
const { code } = await transform(source, { loader: "ts", format: "esm" });
const { registerNormalizeMessageLinks } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);

const guildId = "123456789012345678";
const channelId = "234567890123456789";
const messageId = "345678901234567890";
const guildMessage = { messageId, message: { id: messageId, channel_id: channelId, guild_id: guildId } };

function fixture(defaults) {
    const copied = [];
    const toasts = [];
    const settings = { normalizeMessageLinksEnabled: undefined };
    let action;
    const section = registerNormalizeMessageLinks({
        settings: {
            define(schema) {
                assert.equal(schema.normalizeMessageLinksEnabled.type, "switch");
                settings.normalizeMessageLinksEnabled = schema.normalizeMessageLinksEnabled.default;
                return settings;
            }
        },
        ui: {
            addMessageAction(options) { action = options; },
            copy(value) { copied.push(value); },
            toast(value) { toasts.push(value); }
        }
    }, defaults);
    return { action, copied, toasts, settings, section };
}

test("the separate copy action is disabled unless opted in or previously enabled", () => {
    const standard = fixture();
    assert.equal(standard.action.visible(guildMessage), false);
    standard.action.onPress(guildMessage);
    assert.deepEqual(standard.copied, []);
    assert.equal(fixture({ enabled: true }).action.visible(guildMessage), true);
});

test("copies the canonical URL of the selected guild message", () => {
    const { action, copied, toasts } = fixture({ enabled: true });
    action.onPress({ ...guildMessage, channelId: "456789012345678901" });
    assert.deepEqual(copied, [`https://discord.com/channels/${guildId}/${channelId}/${messageId}`]);
    assert.equal(toasts.length, 1);
});

test("copies a private link when the context explicitly identifies a DM or group DM", () => {
    const { action, copied } = fixture({ enabled: true });
    for (const channelType of [1, 3]) {
        const context = { messageId, message: { id: messageId, channel_id: channelId, channel_type: channelType } };
        assert.equal(action.visible(context), true);
        action.onPress(context);
    }
    assert.deepEqual(copied, Array(2).fill(`https://discord.com/channels/@me/${channelId}/${messageId}`));
});

test("does not offer or copy guessed links when the message context is incomplete or invalid", () => {
    const { action, copied, toasts } = fixture({ enabled: true });
    const invalid = [
        { messageId },
        { messageId, message: { id: messageId, channel_id: channelId } },
        { messageId, message: { ...guildMessage.message, guild_id: "@me", channel_type: 1 } },
        { messageId, message: { ...guildMessage.message, guild_id: `${guildId}\n` } },
        { messageId, message: { ...guildMessage.message, channel_id: "x/../@me" } },
        { messageId: channelId, message: guildMessage.message }
    ];
    for (const context of invalid) {
        assert.equal(action.visible(context), false);
        action.onPress(context);
    }
    assert.deepEqual(copied, []);
    assert.deepEqual(toasts, []);
});

test("checks the live preference again when the menu item is pressed", () => {
    const { action, copied, settings } = fixture({ enabled: true });
    assert.equal(action.visible(guildMessage), true);
    settings.normalizeMessageLinksEnabled = false;
    action.onPress(guildMessage);
    assert.deepEqual(copied, []);
});
