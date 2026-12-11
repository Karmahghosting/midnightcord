/*
 * Midnightcord port of the ViewIcons plugin.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerViewIcons } from "../view-icons.mts";

const messageId = "123456789012345679";
const userId = "123456789012345678";
const hash = "0123456789abcdef0123456789abcdef";
const root = "https://cdn.discordapp.com";
const author = { id: userId, avatar: hash, discriminator: "0" };
const contextFor = avatarAuthor => ({ messageId, message: { id: messageId, author: avatarAuthor } });

function fixture() {
    const actions = [];
    const opened = [];
    const copied = [];
    const settings = {};
    let unload;
    const host = {
        ui: {
            addMessageAction: action => actions.push(action),
            openUrl: url => opened.push(url),
            copy: url => copied.push(url)
        },
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        onUnload: cleanup => { unload = cleanup; }
    };
    return { host, actions, opened, copied, settings, unload: () => unload() };
}

test("uses the static format and size only after opt-in and an explicit menu action", () => {
    const { host, actions, opened, copied, settings, unload } = fixture();
    assert(registerViewIcons(host, { format: "png", imgSize: "512" }));
    const [copy, open] = actions;
    const context = contextFor(author);
    assert.equal(copy.visible(context), false);
    open.onPress(context);
    assert.deepEqual(opened, []);
    settings.viewIconsEnabled = true;
    assert.equal(copy.visible(context), true);
    assert.deepEqual(copied, []);
    copy.onPress(context);
    assert.deepEqual(copied, [`${root}/avatars/${userId}/${hash}.png?size=512`]);

    settings.viewIconsFormat = "jpg";
    settings.viewIconsImgSize = "4096";
    open.onPress(context);
    assert.deepEqual(opened, [`${root}/avatars/${userId}/${hash}.jpg?size=4096`]);
    unload();
    assert.equal(open.visible(context), false);
    open.onPress(context);
    assert.equal(opened.length, 1);
});

test("preserves supported animation and uses the public avatar formulas for default avatars", () => {
    const { host, actions, copied } = fixture();
    registerViewIcons(host, { enabled: true, format: "jpg", imgSize: "256" });
    const [copy] = actions;
    copy.onPress(contextFor({ ...author, avatar: `a_${hash}` }));
    copy.onPress(contextFor({ ...author, avatar: null }));
    copy.onPress(contextFor({ ...author, avatar: null, discriminator: "1234" }));
    assert.deepEqual(copied, [
        `${root}/avatars/${userId}/a_${hash}.webp?size=256&animated=true`,
        `${root}/embed/avatars/${(BigInt(userId) >> 22n) % 6n}.png`,
        `${root}/embed/avatars/4.png`
    ]);
});

test("rejects incomplete or untrusted avatar metadata and restricts output settings", () => {
    const { host, actions, copied, opened, settings } = fixture();
    registerViewIcons(host, { enabled: true, format: "svg", imgSize: "16" });
    const context = contextFor(author);
    for (const invalid of [
        { messageId },
        { ...context, messageId: userId },
        { ...context, message: { ...context.message, webhook_id: userId } },
        contextFor({ ...author, avatar: null, discriminator: undefined }),
        contextFor({ ...author, avatar: undefined }),
        contextFor({ ...author, avatar: `https://example.test/${hash}` }),
        contextFor({ ...author, avatar: `${hash}\n` }),
        contextFor({ ...author, id: `${userId}/test` }),
        contextFor({ ...author, id: "18446744073709551616" })
    ]) {
        for (const action of actions) {
            assert.equal(action.visible(invalid), false);
            action.onPress(invalid);
        }
    }
    assert.deepEqual(copied, []);
    assert.deepEqual(opened, []);
    assert.equal(settings.viewIconsFormat, "webp");
    assert.equal(settings.viewIconsImgSize, "1024");
    settings.viewIconsFormat = "png?location=example.test";
    settings.viewIconsImgSize = "2048#fragment";
    actions[0].onPress(context);
    assert.deepEqual(copied, [`${root}/avatars/${userId}/${hash}.webp?size=1024`]);
});

test("registers only available actions and omits the module without either capability", () => {
    const copyOnly = fixture();
    delete copyOnly.host.ui.openUrl;
    assert(registerViewIcons(copyOnly.host));
    assert.equal(copyOnly.actions.length, 1);
    assert.match(copyOnly.actions[0].label, /Copier/);
    const unsupported = fixture();
    delete unsupported.host.ui.addMessageAction;
    assert.equal(registerViewIcons(unsupported.host), undefined);
    assert.deepEqual(unsupported.settings, {});
});
