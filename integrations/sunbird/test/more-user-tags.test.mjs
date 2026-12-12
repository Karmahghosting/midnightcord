/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerMoreUserTags } from "../more-user-tags.mts";

const messageId = "123456789012345678";
const webhookId = "234567890123456789";
const otherId = "345678901234567890";

function context(fields = {}) {
    return { messageId, message: { id: messageId, type: 0, author: { id: webhookId }, webhook_id: webhookId, ...fields } };
}

function fixture(preferences, nativeHeader) {
    let schema, accessory, unload;
    let removed = 0;
    let updated = 0;
    const settings = {};
    const module = registerMoreUserTags({
        settings: {
            define(definitions) {
                schema = definitions;
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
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
        module, schema, accessory, unload, counts: () => ({ removed, updated }),
        set(key, value) { settings[key] = value; schema[key].onChange(); }
    };
}

test("adds only the public header accessory and is disabled by default", () => {
    assert.equal(registerMoreUserTags({ ui: {}, settings: { define() { assert.fail(); } } }), undefined);
    const view = fixture();
    assert.equal(view.module.title, "Libellé Webhook");
    assert.equal(view.accessory.placement, "header");
    assert.equal(view.schema.moreUserTagsEnabled.default, false);
    assert.equal(view.accessory.render(context()), null);
    view.set("moreUserTagsEnabled", true);
    assert.deepEqual(view.accessory.render(context()), { text: "Webhook" });
    assert.deepEqual(view.counts(), { removed: 0, updated: 1 });
});

test("preserves the original chat visibility, custom label and followed-announcement options", () => {
    const view = fixture({ enabled: true, tagSettings: { WEBHOOK: { text: " Livraison ", showInChat: false } } });
    assert.equal(view.accessory.render(context()), null);
    view.set("moreUserTagsWebhookShowInChat", true);
    assert.deepEqual(view.accessory.render(context()), { text: "Livraison" });
    const followed = context({ message_reference: { channel_id: otherId } });
    const flagged = context({ flags: 2 });
    assert.equal(view.accessory.render(followed), null);
    assert.equal(view.accessory.render(flagged), null);
    view.set("moreUserTagsShowWebhookTagFully", true);
    assert.deepEqual(view.accessory.render(followed), { text: "Livraison" });
    assert.deepEqual(view.accessory.render(flagged), { text: "Livraison" });
    view.set("moreUserTagsWebhookText", "Publication");
    assert.deepEqual(view.accessory.render(context()), { text: "Publication" });
    view.set("moreUserTagsWebhookText", "invalid\nlabel");
    assert.deepEqual(view.accessory.render(context()), { text: "Webhook" });
});

test("labels only the matching documented webhook author and ignores other users and applications", () => {
    const view = fixture({ enabled: true });
    assert.deepEqual(view.accessory.render(context({ application_id: null, interaction_metadata: null })), { text: "Webhook" });
    for (const row of [
        context({ author: { id: otherId }, webhook_id: undefined }),
        context({ author: { id: otherId } }),
        context({ author: { id: webhookId, bot: true, discriminator: "0000" }, webhook_id: undefined }),
        context({ author: { id: webhookId, username: "Webhook" }, webhook_id: "bad" }),
        context({ application_id: otherId }),
        context({ interaction_metadata: { id: otherId } }),
        { messageId },
        { ...context(), messageId: otherId }
    ]) assert.equal(view.accessory.render(row), null);
});

test("respects the native header capability while retaining the rich accessory path", () => {
    const unavailable = fixture({ enabled: true }, false);
    assert.equal(unavailable.module, undefined);
    assert.equal(unavailable.accessory, undefined);
    const native = fixture({ enabled: true }, true);
    assert.equal(native.accessory.placement, "header");
    assert.deepEqual(native.accessory.render(context()), { text: "Webhook" });
});

test("removes its own accessory exactly once and ignores stale rendering or updates", () => {
    const view = fixture({ enabled: true });
    assert.ok(view.accessory.render(context()));
    view.unload();
    view.unload();
    view.set("moreUserTagsWebhookText", "Livraison");
    assert.equal(view.accessory.render(context()), null);
    assert.deepEqual(view.counts(), { removed: 1, updated: 0 });
});
