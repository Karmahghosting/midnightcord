/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerMessageInspection } from "../message-inspection.mts";

const messageId = "123456789012345678";
const channelId = "234567890123456789";
const userId = "345678901234567890";
const nextUser = "456789012345678901";
const attachmentId = "678901234567890123";

function context(fields = {}) {
    return { messageId, currentUserId: userId, message: { id: messageId, channel_id: channelId, ...fields } };
}

function fixture({ preferences, show = () => -1 } = {}) {
    const settings = {};
    const actions = [];
    const sheets = [];
    const copied = [];
    let switchAccount, unload;
    const modules = registerMessageInspection({
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) {
                    assert.equal(spec.type, "switch");
                    settings[key] = spec.default;
                }
                return settings;
            }
        },
        ui: {
            addMessageAction(action) { actions.push(action); },
            async showSheet(options) { sheets.push(options); return show(); },
            copy(text) { copied.push(text); }
        },
        onAccountSwitch(listener) { switchAccount = listener; },
        onUnload(listener) { unload = listener; }
    }, preferences);
    return { modules, settings, actions, sheets, copied, switchAccount, unload };
}

const enabled = { CopyStickerLinks: { enabled: true }, ViewRaw: { enabled: true } };

async function press(action, ctx) {
    action.onPress(ctx);
    await setImmediate();
}

test("raw inspection is opt-in and sticker actions stay absent without a foreground view", async () => {
    const ctx = context({ sticker_items: [{ id: attachmentId, format_type: 1 }] });
    const disabled = fixture({ preferences: { ViewRaw: { enabled: "true" } } });
    for (const action of disabled.actions) {
        assert.equal(action.visible(ctx), false);
        await press(action, ctx);
    }
    assert.deepEqual(disabled.sheets, []);
    assert.equal(disabled.modules.length, 2);
    assert.deepEqual(disabled.actions.map(action => action.label), ["Voir les données du message"]);

    const { actions, sheets } = fixture({ preferences: enabled });
    for (const action of actions) {
        assert.equal(action.visible(ctx), true);
        for (const invalid of [{ ...ctx, messageId: channelId }, context({ channel_id: "bad" }), { messageId, currentUserId: userId }]) {
            assert.equal(action.visible(invalid), false);
            await press(action, invalid);
        }
    }
    assert.deepEqual(sheets, []);
});

test("displays plaintext and copies projected metadata without private or signed attachment fields", async () => {
    const fixtureHost = fixture({ preferences: enabled, show: () => 0 });
    const visibleLink = `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/image.png`;
    const content = `**Salut** [lien](${visibleLink}?ex=257&is=255&hm=fixture-signature)`;
    await press(fixtureHost.actions[0], context({
        author: { id: userId, email: "fixture-private@example.com", privateValue: "ignored" },
        attachments: [{ id: attachmentId, filename: "image.png", size: 100, url: `${visibleLink}?hm=fixture-signature` }],
        content,
        timestamp: "2026-12-11T12:52:23.123+00:00",
        edited_timestamp: null,
        pinned: false,
        flags: 4,
        type: 0,
        referenced_message: { content: "fixture-undisplayed" }
    }));
    assert.equal(fixtureHost.sheets[0].monospace, true);
    assert.ok(fixtureHost.sheets[0].text.endsWith(`**Salut** [lien](${visibleLink})`));
    assert.ok(!fixtureHost.sheets[0].text.includes("fixture-"));
    assert.deepEqual(JSON.parse(fixtureHost.copied[0]), {
        id: messageId, channel_id: channelId, author: { id: userId }, timestamp: "2026-12-11T12:52:23.123+00:00",
        edited_timestamp: null, type: 0, flags: 4, pinned: false, attachments: [{ id: attachmentId, filename: "image.png", size: 100 }], sticker_items: []
    });

    const raw = fixture({ preferences: enabled, show: () => 1 });
    await press(raw.actions[0], context({ content }));
    assert.deepEqual(raw.copied, [`**Salut** [lien](${visibleLink})`]);
});

test("withholds secret-looking or oversized plaintext and cancels outstanding actions on context changes", async () => {
    const hidden = fixture({ preferences: enabled, show: () => 1 });
    for (const content of [
        "password=Fixture-u7D3a9S6-v0Qf2",
        "https://name:short@example.com",
        "https://canary.discord.com/api/webhooks/123456789/fixture-credential",
        "mct1.FixtureXzPAb2VrL9yZt0a1F5jNlMX",
        "a".repeat(8001)
    ]) {
        await press(hidden.actions[0], context({ content }));
        const sheet = hidden.sheets.at(-1);
        assert.deepEqual(sheet.options, ["Copier le JSON"]);
        assert.ok(!sheet.text.includes(content));
    }
    assert.deepEqual(hidden.copied, []);

    for (const end of [f => f.switchAccount(nextUser), f => f.unload(), f => { f.settings.viewRawEnabled = false; }]) {
        let resume;
        const fixtureHost = fixture({ preferences: enabled, show: () => new Promise(resolve => { resume = resolve; }) });
        const pending = press(fixtureHost.actions[0], context({ content: "Texte à copier" }));
        assert.equal(fixtureHost.sheets.length, 1);
        end(fixtureHost);
        resume(1);
        await pending;
        assert.deepEqual(fixtureHost.copied, []);
    }
});
