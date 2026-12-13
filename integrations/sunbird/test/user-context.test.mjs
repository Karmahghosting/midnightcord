/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerUserContextTools } from "../user-context.mts";

const userId = "123456789012345678";
const userMenu = { target: "user", id: userId, userId };
const accountId = "223456789012345678";
const secondAccount = "323456789012345678";

function fixture() {
    const menus = [];
    const sections = [];
    const clipboard = [];
    const settings = {};
    const descriptors = {};
    let unload;
    const host = {
        settings: {
            define(schema) {
                Object.assign(descriptors, schema);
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
    return { host, menus, sections, clipboard, settings, descriptors, unload: () => unload() };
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
    assert.equal(registerUserContextTools(menusOnly.host).length, 3);
    assert.equal(menusOnly.menus.length, 3);
    assert.equal(menusOnly.sections.length, 0);
    menusOnly.settings.showIdEnabled = true;
    menusOnly.menus[2].onPress(userMenu);
    assert.deepEqual(menusOnly.clipboard, [userId]);

    const noCapabilities = fixture();
    delete noCapabilities.host.ui.copy;
    delete noCapabilities.host.ui.addProfileSection;
    assert.deepEqual(registerUserContextTools(noCapabilities.host), []);
    assert.deepEqual(noCapabilities.settings, {});
});

function nativeCardFixture() {
    const f = fixture();
    const pages = [];
    let activeAccount = accountId;
    let onAccountSwitch;
    f.host.onAccountSwitch = callback => { onAccountSwitch = callback; };
    delete f.host.ui.addProfileSection;
    f.host.ui.currentPlace = () => ({ currentUserId: activeAccount });
    f.host.ui.supportsRevocablePageOnClose = true;
    f.host.ui.openRevocablePage = options => {
        const page = {
            ...options,
            closed: false,
            revoke() {
                page.closed = true;
                options.onClose();
            }
        };
        pages.push(page);
        return page;
    };
    registerUserContextTools(f.host);
    return {
        ...f, pages, menu: f.menus.find(item => item.label === "Afficher l’identifiant du profil"),
        setAccount(id, event = true) {
            activeAccount = id;
            if (event) onAccountSwitch();
        }
    };
}

test("native user menu shows and copies the exact snowflake with no profile section", () => {
    const f = nativeCardFixture();
    const context = { ...userMenu, currentUserId: accountId };
    assert.equal(f.menu.visible(context), false);
    f.menu.onPress(context);
    assert.deepEqual(f.pages, []);
    f.settings.showIdEnabled = true;
    for (const invalid of [userMenu, { ...context, currentUserId: secondAccount }, { ...context, userId: secondAccount }]) {
        assert.equal(f.menu.visible(invalid), false);
        f.menu.onPress(invalid);
    }
    assert.deepEqual(f.pages, []);
    assert.equal(f.menu.visible(context), true);
    f.menu.onPress(context);
    assert.equal(f.pages[0].title, "Identifiant Discord");
    assert.deepEqual(f.pages[0].sections[0], { type: "text", text: userId });
    const button = f.pages[0].sections[1].buttons[0];
    assert.equal(button.label, "Copier l’identifiant");
    button.onPress();
    assert.deepEqual(f.clipboard, [userId]);
    f.setAccount(secondAccount, false);
    button.onPress();
    assert.deepEqual(f.clipboard, [userId]);
    f.setAccount(secondAccount);
    assert.equal(f.pages[0].closed, true);
});

test("replaced, dismissed, disabled and unloaded ID cards lose their copy callbacks", () => {
    const f = nativeCardFixture();
    f.settings.showIdEnabled = true;
    const context = { ...userMenu, currentUserId: accountId };
    f.menu.onPress(context);
    f.menu.onPress(context);
    assert.equal(f.pages[0].closed, true);
    f.pages[0].sections[1].buttons[0].onPress();
    f.pages[1].onClose();
    f.pages[1].sections[1].buttons[0].onPress();
    f.menu.onPress(context);
    f.settings.showIdEnabled = false;
    f.descriptors.showIdEnabled.onChange();
    assert.equal(f.pages[2].closed, true);
    f.pages[2].sections[1].buttons[0].onPress();
    f.settings.showIdEnabled = true;
    f.menu.onPress(context);
    f.unload();
    assert.equal(f.pages[3].closed, true);
    f.pages[3].sections[1].buttons[0].onPress();
    assert.deepEqual(f.clipboard, []);
    assert.equal(f.menu.visible(context), false);
});
