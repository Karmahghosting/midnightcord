/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerMessageLinkTooltip } from "../message-link-tooltip.mts";

const messageId = "123456789012345678";
const channelId = "234567890123456789";
const targetId = "345678901234567890";
const otherChannel = "456789012345678901";
const accountId = "567890123456789012";
const nextAccount = "678901234567890123";

function reply(source = {}, reference = {}, currentUserId = accountId) {
    return {
        messageId, currentUserId,
        message: {
            id: messageId, channel_id: channelId, type: 19,
            message_reference: { message_id: targetId, channel_id: channelId, ...reference },
            referenced_message: { id: targetId, channel_id: channelId, author: { global_name: "Alice", username: "alice" }, content: "Bonjour", ...source }
        }
    };
}

function forward(source = {}, currentUserId = accountId) {
    return {
        messageId, currentUserId,
        message: {
            id: messageId, channel_id: channelId, type: 0,
            message_reference: { type: 1, message_id: targetId, channel_id: otherChannel },
            message_snapshots: [{ message: { content: "Bonjour", ...source } }]
        }
    };
}

function fixture(preferences) {
    let action, switchAccount, unload, schema;
    let closed = 0;
    let removed = 0;
    const settings = {};
    const pages = [];
    const module = registerMessageLinkTooltip({
        settings: {
            define(definitions) {
                schema = definitions;
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        ui: {
            addMessageAction(options) {
                action = options;
                return () => { removed++; };
            },
            openPage(options) {
                pages.push(options);
                return { close() { closed++; } };
            }
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, preferences);
    return {
        module, action, settings, pages, switchAccount, unload, counts: () => ({ closed, removed }),
        set(key, value) { settings[key] = value; schema[key].onChange(); }
    };
}

test("is opt-in and keeps the original reply and forward preferences", () => {
    assert.equal(registerMessageLinkTooltip({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture({ onForward: false });
    assert.equal(view.module.title, "Aperçu des messages liés");
    assert.equal(view.settings.messageLinkTooltipEnabled, false);
    for (const row of [reply(), forward()]) assert.equal(view.action.visible(row), false);
    view.action.onPress(reply());
    assert.deepEqual(view.pages, []);
    view.set("messageLinkTooltipEnabled", true);
    assert.equal(view.action.visible(reply()), true);
    assert.equal(view.action.visible(forward()), false);
    view.set("messageLinkTooltipOnReply", false);
    view.set("messageLinkTooltipOnForward", true);
    assert.equal(view.action.visible(reply()), false);
    assert.equal(view.action.visible(forward()), true);
});

test("previews only matching reply text and counts media without rendering URLs or spoiler contents", () => {
    const view = fixture({ enabled: true });
    view.action.onPress(reply({
        content: "Bonjour ||secret\nprivé||, et ||autre texte à masquer",
        attachments: [{ filename: "fixture-private.png", url: "https://example.com/image?secret=" }],
        embeds: [{ url: "https://example.com/embed?secret=" }]
    }));
    assert.deepEqual(view.pages, [{
        title: "Message cité",
        sections: [
            { type: "text", title: "Alice", text: "Bonjour [spoiler masqué], et [spoiler masqué]" },
            { type: "text", title: undefined, text: "1 pièce jointe · 1 aperçu intégré" }
        ]
    }]);
    view.action.onPress(reply({ content: "", flags: 4, attachments: [{}, {}], embeds: [{}, {}] }));
    assert.deepEqual(view.pages[1].sections, [{ type: "text", title: "Alice", text: "2 pièces jointes" }]);
    assert.deepEqual(view.counts(), { closed: 1, removed: 0 });
});

test("uses a single embedded forward snapshot without looking through the original or stale cache", () => {
    const view = fixture({ enabled: true });
    const row = forward({ content: "source partagée", author: { global_name: "Hors périmètre" } });
    row.message.referenced_message = reply({ content: "données non prévues" }).message.referenced_message;
    view.action.onPress(row);
    assert.deepEqual(view.pages, [{
        title: "Message transféré",
        sections: [{ type: "text", title: undefined, text: "source partagée" }]
    }]);
    const ambiguous = forward();
    ambiguous.message.message_snapshots.push(ambiguous.message.message_snapshots[0]);
    const unavailable = reply();
    unavailable.message.referenced_message = null;
    const hidden = [
        ambiguous, unavailable, reply({ id: otherChannel }), reply({ channel_id: otherChannel }),
        reply({}, { message_id: messageId }), reply({ flags: 64 }), forward({ flags: 64 }),
        reply({ content: "", embeds: [{ url: "hidden" }], flags: 4 }),
        { messageId, currentUserId: accountId, message: { id: messageId, channel_id: channelId, content: "https://discord.com/channels/1/2/3" } }
    ];
    for (const ctx of hidden) {
        assert.equal(view.action.visible(ctx), false);
        view.action.onPress(ctx);
    }
    assert.equal(view.pages.length, 1);
});

test("bounds previews without breaking Unicode and closes stale previews on account change and unload", () => {
    const view = fixture({ enabled: true });
    const large = reply({ content: "a".repeat(1_998) + "💬" + "more" });
    view.action.onPress(large);
    assert.equal(view.pages[0].sections[0].text, "a".repeat(1_998) + "…");
    view.switchAccount(nextAccount);
    view.action.onPress(large);
    assert.equal(view.pages.length, 1);
    view.action.onPress(forward({}, nextAccount));
    view.set("messageLinkTooltipOnForward", false);
    assert.equal(view.pages.length, 2);
    view.action.onPress(reply({}, {}, nextAccount));
    view.unload();
    view.unload();
    assert.deepEqual(view.counts(), { closed: 3, removed: 1 });
});
