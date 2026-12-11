/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerCopyEmojiMarkdown } from "../copy-emoji-markdown.mts";

const messageId = "123456789012345678";
const userId = "234567890123456789";
const nextUser = "345678901234567890";
const staticEmoji = "<:Duck_2:456789012345678901>";
const animated = "<a:wiggle:5678901234567890123>";

function context(content, currentUserId = userId) {
    return { messageId, currentUserId, message: { id: messageId, content } };
}

function fixture(defaults) {
    const settings = { copyEmojiMarkdownEnabled: undefined };
    const copied = [];
    const toasts = [];
    let action, switchAccount, unload;
    const module = registerCopyEmojiMarkdown({
        settings: {
            define(schema) {
                assert.equal(schema.copyEmojiMarkdownEnabled.type, "switch");
                settings.copyEmojiMarkdownEnabled = schema.copyEmojiMarkdownEnabled.default;
                return settings;
            }
        },
        ui: {
            addMessageAction(options) { action = options; },
            copy(text) { copied.push(text); },
            toast(text) { toasts.push(text); }
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    }, defaults);
    return { module, settings, copied, toasts, action, switchAccount, unload };
}

test("the action is disabled unless opted in or previously enabled", () => {
    const ctx = context(staticEmoji);
    const disabled = fixture();
    assert.equal(disabled.action.visible(ctx), false);
    disabled.action.onPress(ctx);
    assert.deepEqual(disabled.copied, []);
    assert.equal(fixture({ enabled: true }).action.visible(ctx), true);
    assert.equal(fixture({ enabled: "true" }).action.visible(ctx), false);
});

test("copies one custom emoji without any surrounding message text", () => {
    const { action, copied, toasts } = fixture({ enabled: true });
    const ctx = context(`Bonjour ${staticEmoji} !`);
    assert.equal(action.visible(ctx), true);
    action.onPress(ctx);
    assert.deepEqual(copied, [staticEmoji]);
    assert.equal(toasts.length, 1);
});

test("normalizes name suffixes, keeps animation and preserves emoji order and repetition", () => {
    const { action, copied } = fixture({ enabled: true });
    const disambiguated = animated.replace("wiggle:", "wiggle~12:");
    action.onPress(context(`${staticEmoji} 🥳\n${disambiguated} encore ${staticEmoji}`));
    assert.deepEqual(copied, [`${staticEmoji} ${animated} ${staticEmoji}`]);
});

test("does not offer or copy malformed, unrelated, oversized or unavailable content", () => {
    const { action, copied, toasts } = fixture({ enabled: true });
    const contexts = [
        context("👋 :wave: <@456789012345678901> <t:1716425000:R>"),
        context("<:bad-name:456789012345678901> <:bad:12345> <:bad:456789012345678901234>"),
        context("a".repeat(32_000) + staticEmoji),
        { messageId, currentUserId: userId },
        { ...context(staticEmoji), messageId: nextUser }
    ];
    for (const ctx of contexts) {
        assert.equal(action.visible(ctx), false);
        action.onPress(ctx);
    }
    assert.deepEqual(copied, []);
    assert.deepEqual(toasts, []);
});

test("checks the live preference and ignores previous-account or unloaded callbacks", () => {
    const { action, copied, settings, switchAccount, unload } = fixture({ enabled: true });
    const old = context(staticEmoji);
    assert.equal(action.visible(old), true);
    settings.copyEmojiMarkdownEnabled = false;
    action.onPress(old);
    settings.copyEmojiMarkdownEnabled = true;
    switchAccount(nextUser);
    action.onPress(old);
    assert.equal(action.visible(old), false);
    assert.equal(action.visible(context(animated, nextUser)), true);
    unload();
    action.onPress(context(animated, nextUser));
    assert.deepEqual(copied, []);
});
