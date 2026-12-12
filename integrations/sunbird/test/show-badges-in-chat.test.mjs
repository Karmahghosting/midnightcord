/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerShowBadgesInChat } from "../show-badges-in-chat.mts";

const messageId = "123456789012345678";
const authorId = "234567890123456789";

function context(author) {
    return { messageId, message: { id: messageId, author } };
}

function fixture(preferences, nativeHeader) {
    let accessory, unload, schema;
    let updated = 0;
    let removed = 0;
    const state = {};
    const module = registerShowBadgesInChat({
        settings: {
            define(spec) {
                schema = spec;
                for (const [key, { default: value }] of Object.entries(spec)) state[key] = value;
                return state;
            }
        },
        ui: {
            ...(nativeHeader !== undefined && { isNativeDesktopMessageAccessory: true, supportsMessageAccessoryHeader: nativeHeader }),
            addMessageAccessory(options) {
                accessory = options;
                const remove = () => { removed++; };
                remove.update = () => { updated++; };
                return remove;
            }
        },
        onUnload(handler) { unload = handler; }
    }, preferences);
    return {
        module, accessory, schema, unload, counts: () => ({ removed, updated }),
        toggle(value, key = "showBadgesInChatEnabled") { state[key] = value; schema[key].onChange(); }
    };
}

test("registers an opt-in header accessory on the published API", () => {
    assert.equal(registerShowBadgesInChat({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture();
    const message = context({ id: authorId, public_flags: 1 });
    assert.equal(view.module.title, "Badges publics Discord");
    assert.equal(view.accessory.placement, "header");
    assert.equal(view.schema.showBadgesInChatEnabled.default, false);
    assert.equal(view.accessory.render(message), null);
    view.toggle(true);
    assert.deepEqual(view.accessory.render(message), { text: "Équipe Discord" });
    view.toggle(false);
    assert.equal(view.accessory.render(message), null);
    assert.deepEqual(view.counts(), { removed: 0, updated: 2 });
    const hidden = fixture({ enabled: true, showDiscordProfile: false });
    assert.equal(hidden.schema.showBadgesInChatEnabled.default, true);
    assert.equal(hidden.schema.showBadgesInChatShowDiscordProfile.default, false);
    assert.equal(hidden.accessory.render(message), null);
    hidden.toggle(true, "showBadgesInChatShowDiscordProfile");
    assert.deepEqual(hidden.accessory.render(message), { text: "Équipe Discord" });
});

test("respects native placement and keeps complete labels inside the renderer's byte limit", () => {
    assert.equal(fixture({ enabled: true }, false).module, undefined);
    const native = fixture({ enabled: true }, true);
    const flags = [0, 1, 2, 6, 7, 8, 3, 14, 17, 9, 18].reduce((result, bit) => result | (1 << bit), 0);
    const { text } = native.accessory.render(context({ id: authorId, public_flags: flags }));
    assert.match(text, /^Équipe Discord · Partenaire Discord/);
    assert.ok(Buffer.byteLength(text) <= 63);
    const [, visible, hidden] = /^(.*?) \+(\d+)$/.exec(text);
    assert.equal(visible.split(" · ").length + Number(hidden), 11);
});

test("renders just the original public profile labels in their original order", () => {
    const view = fixture({ enabled: true });
    const originalFlags = (1 << 3) | (1 << 0) | (1 << 17) | (1 << 9) | (1 << 8);
    const unrelated = (1 << 16) | (1 << 19);
    assert.deepEqual(view.accessory.render(context({ id: authorId, public_flags: originalFlags + unrelated })), {
        text: "Équipe Discord · HypeSquad Balance · Bug Hunter niveau 1 · Développeur de bot pionnier · Soutien de la première heure"
    });
    assert.deepEqual(view.accessory.render(context({ id: authorId, public_flags: 2 ** 35 + (1 << 14) })), {
        text: "Bug Hunter niveau 2"
    });
    assert.equal(view.accessory.render(context({ id: authorId, public_flags: unrelated })), null);
});

test("does not infer badges from private flags, premium fields, missing data or mismatched cache rows", () => {
    const view = fixture({ enabled: true });
    const message = context({ id: authorId, public_flags: 1 });
    const inherited = Object.assign(Object.create({ public_flags: 1 }), { id: authorId });
    const invalid = [
        { messageId },
        { ...message, messageId: authorId },
        context({ id: "99999999999999999999", public_flags: 1 }),
        context({ id: authorId, flags: 1, premium_type: 2, publicFlags: 1 }),
        context(inherited),
        ...[undefined, null, 0, -1, 0.9, "1", Number.NaN, Number.MAX_SAFE_INTEGER + 2].map(public_flags => context({ id: authorId, public_flags }))
    ];
    for (const row of invalid) assert.equal(view.accessory.render(row), null);
});

test("removes the accessory once and ignores stale rendering or updates after unload", () => {
    const view = fixture({ enabled: true });
    const message = context({ id: authorId, public_flags: 1 << 2 });
    assert.ok(view.accessory.render(message));
    view.unload();
    view.unload();
    view.toggle(true);
    assert.equal(view.accessory.render(message), null);
    assert.deepEqual(view.counts(), { removed: 1, updated: 0 });
});
