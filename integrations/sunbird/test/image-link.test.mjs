/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerImageLink } from "../image-link.mts";

const messageId = "123456789012345678";
const firstAccount = "234567890123456789";
const secondAccount = "345678901234567890";
const address = "https://cdn.example.com/image.png";

function context(content = address, embeds = [{ type: "image", url: content }], flags = 0, currentUserId = firstAccount) {
    return { messageId, currentUserId, message: { id: messageId, content, embeds, flags } };
}

function fixture({ enabled = true, canCopy = true } = {}) {
    let accessory, action, unload, switchAccount, spec;
    let updated = 0;
    let removed = 0;
    const settings = { imageLinkEnabled: false };
    const copied = [];
    const module = registerImageLink({
        settings: {
            define({ imageLinkEnabled }) {
                spec = imageLinkEnabled;
                settings.imageLinkEnabled = spec.default;
                return settings;
            }
        },
        ui: {
            addMessageAccessory(options) {
                accessory = options;
                const remove = () => { removed++; };
                remove.update = () => { updated++; };
                return remove;
            },
            ...(canCopy && {
                addMessageAction(options) {
                    action = options;
                    return () => { removed++; };
                },
                copy(text) { copied.push(text); }
            })
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    }, { enabled });
    return {
        module, accessory, action, copied, unload, switchAccount, spec,
        counts: () => ({ removed, updated }),
        toggle(value) { settings.imageLinkEnabled = value; spec.onChange(); }
    };
}

test("is opt-in and reveals the matching image address as plain content after enabling", () => {
    assert.equal(registerImageLink({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture({ enabled: false });
    assert.equal(view.module.title, "Lien des images");
    assert.equal(view.spec.default, false);
    assert.equal(view.accessory.placement, "content");
    assert.equal(view.accessory.render(context()), null);
    assert.equal(view.action.visible(context()), false);
    view.action.onPress(context());
    assert.deepEqual(view.copied, []);
    view.toggle(true);
    assert.deepEqual(view.accessory.render(context()), { text: address });
    assert.equal(view.action.visible(context()), true);
    const noClipboard = fixture({ canCopy: false });
    assert.equal(noClipboard.action, undefined);
    assert.deepEqual(noClipboard.accessory.render(context()), { text: address });
});

test("matches the cached original image or thumbnail and strips query strings and fragments", () => {
    const view = fixture();
    const source = `${address}?hm=fixture-signature&width=512#source`;
    for (const embed of [
        { type: "image", url: source },
        { type: "image", image: { url: source }, url: "https://ignore.example.com/post" },
        { type: "image", thumbnail: { url: source } }
    ]) {
        const message = context(` ${source} `, [embed]);
        assert.deepEqual(view.accessory.render(message), { text: address });
        view.action.onPress(message);
    }
    assert.deepEqual(view.copied, [address, address, address]);
});

test("skips nonmatching, suppressed, spoofed, private-credential or already surrounded links", () => {
    const view = fixture();
    const hidden = [
        context("Commentaire " + address),
        context("<" + address + ">"),
        context("||" + address + "||"),
        context(address, [{ type: "image", url: address }], 4),
        context(address, [{ type: "link", url: address, image: { url: address } }]),
        context(address, [{ type: "image", image: { proxy_url: address } }]),
        context(address, [{ type: "image", url: "https://other.example.com/image.png" }]),
        context("https://name:fixture@cdn.example.com/image.png"),
        context("http://cdn.example.com/image.png"),
        context("https://127.0.0.1/image.png"),
        context("https://cdn.example.com\\image.png"),
        { ...context(), messageId: firstAccount },
        { messageId }
    ];
    for (const message of hidden) {
        assert.equal(view.accessory.render(message), null);
        assert.equal(view.action.visible(message), false);
        view.action.onPress(message);
    }
    assert.deepEqual(view.copied, []);
});

test("refreshes on account changes, ignores stale presses and removes both registrations once", () => {
    const view = fixture();
    view.switchAccount(secondAccount);
    view.action.onPress(context());
    assert.equal(view.accessory.render(context()), null);
    const current = context(address, undefined, 0, secondAccount);
    assert.deepEqual(view.accessory.render(current), { text: address });
    view.action.onPress(current);
    view.unload();
    view.unload();
    view.toggle(false);
    view.action.onPress(current);
    assert.deepEqual(view.copied, [address]);
    assert.deepEqual(view.counts(), { removed: 2, updated: 1 });
});
