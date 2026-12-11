/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerUserContextTools } from "../user-context.mts";

const userId = "123456789012345678";
const userMenu = { target: "user", id: userId, userId };

function fixture() {
    const menus = [];
    const sections = [];
    const clipboard = [];
    const settings = {};
    let unload;
    const host = {
        settings: {
            define(schema) {
                for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
                return settings;
            }
        },
        ui: {
            addMenuAction: action => menus.push(action),
            addProfileSection: section => sections.push(section),
            copy: text => clipboard.push(text)
        },
        onUnload: cleanup => { unload = cleanup; }
    };
    return { host, menus, sections, clipboard, settings, unload: () => unload() };
}

test("user tools start disabled and copy the original formats after opt-in", () => {
    const { host, menus, sections, settings, clipboard, unload } = fixture();
    assert.equal(registerUserContextTools(host).length, 3);
    assert.deepEqual(settings, { copyUserMentionEnabled: false, copyUserUrlsEnabled: false, showIdEnabled: false });
    const [mention, url, id] = menus;
    const [profile] = sections;
    for (const menu of menus) {
        assert.equal(menu.target, "user");
        assert.equal(menu.visible(userMenu), false);
        menu.onPress(userMenu);
    }
    assert.deepEqual(clipboard, []);
    assert.equal(profile.render({ userId }), null);

    settings.copyUserMentionEnabled = true;
    settings.copyUserUrlsEnabled = true;
    settings.showIdEnabled = true;
    assert.equal(profile.render({ userId }), userId);
    assert.equal(profile.render({ userId: null }), null);
    assert.equal(profile.render({}), null);
    assert.equal(mention.visible(userMenu), true);
    mention.onPress(userMenu);
    url.onPress({ target: "user", id: userId });
    id.onPress(userMenu);
    assert.deepEqual(clipboard, [`<@${userId}>`, `<https://discord.com/users/${userId}>`, userId]);

    unload();
    for (const menu of menus) {
        assert.equal(menu.visible(userMenu), false);
        menu.onPress(userMenu);
    }
    assert.equal(profile.render({ userId }), null);
    assert.equal(clipboard.length, 3);
});

test("context actions reject non-users, invalid IDs and mismatched menu fields", () => {
    const { host, menus, sections, clipboard } = fixture();
    registerUserContextTools(host, {
        CopyUserMention: { enabled: true }, CopyUserURLs: { enabled: true }, ShowID: { enabled: true }
    });
    assert.equal(menus[0].visible(userMenu), true);
    for (const context of [
        { target: "guild", id: userId },
        { target: "channel", id: userId },
        { ...userMenu, userId: "123456789012345679" },
        ...[123, "123", "000000000000000000", "18446744073709551616", `${userId}\n`, `${userId}/test`]
            .map(id => ({ target: "user", id }))
    ]) {
        for (const menu of menus) {
            assert.equal(menu.visible(context), false);
            menu.onPress(context);
        }
    }
    assert.equal(sections[0].render({ userId: `${userId}\n` }), null);
    assert.deepEqual(clipboard, []);
});

test("each tool is registered only when the host exposes its public capability", () => {
    const report = fixture();
    delete report.host.ui.addMenuAction;
    assert.equal(registerUserContextTools(report.host).length, 1);
    assert.deepEqual(report.settings, { showIdEnabled: false });
    assert.equal(report.menus.length, 0);

    const menusOnly = fixture();
    delete menusOnly.host.ui.addProfileSection;
    assert.equal(registerUserContextTools(menusOnly.host).length, 2);
    assert.equal(menusOnly.menus.length, 2);
    assert.equal(menusOnly.sections.length, 0);

    const noCapabilities = fixture();
    delete noCapabilities.host.ui.copy;
    delete noCapabilities.host.ui.addProfileSection;
    assert.deepEqual(registerUserContextTools(noCapabilities.host), []);
    assert.deepEqual(noCapabilities.settings, {});
});
