/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerBetterGifAltText } from "../better-gif-alt-text.mts";

const messageId = "123456789012345678";

function context(fields) {
    return { messageId, message: { id: messageId, ...fields } };
}

function fixture(enabled = true) {
    let accessory, unload, setting;
    let updated = 0;
    let removed = 0;
    const state = {};
    const module = registerBetterGifAltText({
        settings: {
            define({ betterGifAltTextEnabled }) {
                setting = betterGifAltTextEnabled;
                state.betterGifAltTextEnabled = setting.default;
                return state;
            }
        },
        ui: {
            addMessageAccessory(options) {
                accessory = options;
                const remove = () => { removed++; };
                remove.update = () => { updated++; };
                return remove;
            }
        },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    return {
        module, accessory, setting, unload, counts: () => ({ removed, updated }),
        toggle(value) { state.betterGifAltTextEnabled = value; setting.onChange(); }
    };
}

test("adds a plain native content label only when enabled", () => {
    assert.equal(registerBetterGifAltText({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture(false);
    const row = context({ attachments: [{ filename: "dancing4_cat--jazz2026.GIF", content_type: "image/gif", description: "GIF" }] });
    assert.equal(view.module.title, "Libellés des GIF");
    assert.equal(view.accessory.placement, "content");
    assert.equal(view.setting.default, false);
    assert.equal(view.accessory.render(row), null);
    view.toggle(true);
    assert.deepEqual(view.accessory.render(row), { text: "GIF · dancing cat jazz" });
    view.toggle(false);
    assert.equal(view.accessory.render(row), null);
    assert.deepEqual(view.counts(), { removed: 0, updated: 2 });
});

test("names known cached GIFs from attachments or embedded media without returning URL parameters", () => {
    const view = fixture();
    const row = context({
        attachments: [
            { filename: "danse%20à%20deux.gif" },
            { filename: "DANSE_À_DEUX.gif" },
            { content_type: "image/gif", url: "https://cdn.example.com/cafe-dansant.gif?token=fixture-hidden#tracking" }
        ],
        embeds: [{
            type: "gifv",
            video: { url: "https://cdn.example.com/giphy.mp4" },
            thumbnail: { url: "https://cdn.example.com/tenor.png" },
            url: "https://example.com/view/capybara-friend-gif-12345"
        }]
    });
    assert.deepEqual(view.accessory.render(row), { text: "GIF · danse à deux · cafe dansant · capybara friend" });
});

test("leaves explicit alt descriptions, non-GIF media, spoilers, suppressed embeds and opaque names alone", () => {
    const view = fixture();
    const hidden = [
        context({ attachments: [{ filename: "chat.gif", description: "Un vrai texte alternatif" }] }),
        context({ attachments: [{ filename: "chat.gif", content_type: "image/webp" }] }),
        context({ attachments: [{ filename: "chat.gif", is_spoiler: true }] }),
        context({ attachments: [{ filename: "SPOILER_chat.gif" }] }),
        context({ embeds: [{
            type: "gifv",
            video: { url: "https://cdn.example.com/%53POILER_chat.mp4" },
            url: "https://example.com/view/chat"
        }] }),
        context({ content: "||spoiler||", attachments: [{ filename: "chat.gif" }] }),
        context({ flags: 4, embeds: [{ type: "gifv", video: { url: "https://cdn.example.com/chat.mp4" } }] }),
        context({ embeds: [{ type: "gifv", video: { url: "https://cdn.example.com/chat.mp4", description: "Une description" } }] }),
        context({ attachments: [{ filename: "sh252995a33bd24207cdfbfa3.gif" }] }),
        context({ attachments: [{ filename: "82113684991896850.gif" }] }),
        context({ attachments: [{ filename: "%00invalide.gif" }] }),
        { ...context({ attachments: [{ filename: "chat.gif" }] }), messageId: "234567890123456789" },
        { messageId }
    ];
    for (const row of hidden) assert.equal(view.accessory.render(row), null);
});

test("bounds its labels and unregisters the native accessory exactly once", () => {
    const view = fixture();
    const row = context({
        attachments: ["un", "deux", "trois", "quatre", "cinq", "six"].map(name => ({ filename: name + ".gif" }))
    });
    assert.deepEqual(view.accessory.render(row), { text: "GIF · un · deux · trois · quatre · cinq" });
    const long = view.accessory.render(context({ attachments: [{ filename: "🐈".repeat(90) + ".gif" }] }));
    assert.equal(long?.text, "GIF · " + "🐈".repeat(90));
    view.unload();
    view.unload();
    view.toggle(true);
    assert.deepEqual(view.counts(), { removed: 1, updated: 0 });
    assert.equal(view.accessory.render(row), null);
});
