/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerShowConnections } from "../show-connections.mts";

const userId = "623456789012345678";
const otherUser = "723456789012345678";
const account = "123456789012345678";
const otherAccount = "223456789012345678";
const channel = "323456789012345678";
const guild = "423456789012345678";
const alternate = "523456789012345678";
const menuContext = { id: userId, userId, currentUserId: account, target: "user" };
const flush = () => new Promise(resolve => setImmediate(resolve));
const body = (rows, id = userId) => ({ user: { id }, connected_accounts: rows });
const response = (value, status = 200) => ({ status, ok: status === 200, text: () => JSON.stringify(value) });

function fixture(defaults) {
    let menu, settingsSpec, switchAccount, unload, read;
    let removed = 0;
    const calls = [], copies = [], notices = [], pages = [];
    const settings = {};
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const host = {
        settings: { define(spec) {
            settingsSpec = spec;
            for (const [key, option] of Object.entries(spec)) settings[key] = option.default;
            return settings;
        } },
        discord: { async getForForeground(...args) { calls.push(args); return read(...args); } },
        ui: {
            currentPlace: () => ({ ...place }),
            supportsRevocablePageOnClose: true,
            addMenuAction(spec) { menu = spec; return () => { removed++; }; },
            openRevocablePage(spec) {
                const page = { ...spec, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; } };
            },
            copy: text => copies.push(text),
            toast: text => notices.push(text)
        },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    const module = registerShowConnections(host, defaults);
    return {
        host, module, menu, calls, copies, notices, pages, place,
        get removed() { return removed; },
        set(key, value) { settings[key] = value; settingsSpec[key].onChange(); },
        handle(handler) { read = handler; },
        switched(id) { place.currentUserId = id; switchAccount(id); },
        unload() { unload(); }
    };
}

test("registers an opt-in user menu action and only reads the selected visible profile after a click", async () => {
    const f = fixture();
    assert.equal(f.module.title, "ShowConnections");
    assert.equal(f.menu.target, "user");
    assert.equal(f.menu.visible(menuContext), false);
    f.menu.onPress(menuContext);
    assert.equal(f.calls.length, 0);

    f.handle(() => response(body([{ type: "github", name: "un-compte", verified: true }])));
    f.set("showConnectionsEnabled", true);
    assert.equal(f.menu.visible(menuContext), true);
    assert.equal(f.calls.length, 0);
    f.menu.onPress(menuContext);
    f.menu.onPress(menuContext);
    await flush();
    assert.deepEqual(f.calls, [[account, `/users/${userId}/profile`]]);
    assert.deepEqual(f.pages[0].sections[0], { type: "text", title: "GitHub", text: "un-compte · vérifié" });
    f.pages[0].sections[1].buttons[0].onPress();
    assert.deepEqual(f.copies, ["un-compte"]);

    f.set("showConnectionsEnabled", false);
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.menu.visible(menuContext), false);
    f.menu.onPress(menuContext);
    await flush();
    assert.equal(f.calls.length, 1);
});

test("exposes only the public display names and verification flags from the matching global profile", async () => {
    const f = fixture({ enabled: true });
    f.handle(() => response({
        ...body([
            { type: "github", name: "lune", id: "999", visibility: 1, verified: true, token: "secret-field" },
            { type: "spotify", name: "Nuit", verified: false, metadata: { access_token: "do not show" } },
            { type: "amazon-music", name: "Son", show_activity: false, verified: false },
            { type: "github", name: "lune", visibility: 1, verified: true },
            { type: "twitch", name: "Privé", visibility: 0 },
            { type: "reddit", name: "Privé", visibility: "1" },
            { type: "steam", name: "Privé", show_on_profile: false },
            { type: "xbox", name: "Privé", private: true },
            { type: "xbox", name: "Révoqué", revoked: true },
            { type: "twitch", name: "password=abcdefghijklmnop" },
            { type: "domain", name: "https://example.test/?token=hidden" },
            { type: "__proto__", name: "prototype" },
            { type: "spotify\n", name: "incorrect" },
            { type: "spotify", name: "invalide\u202e" }
        ]),
        connections: [{ type: "github", name: "Données privées" }],
        guild_member_profile: { connected_accounts: [{ type: "twitch", name: "Autre profil" }] }
    }));
    f.menu.onPress(menuContext);
    await flush();
    assert.deepEqual(f.pages[0].sections.filter(s => s.type === "text"), [
        { type: "text", title: "GitHub", text: "lune · vérifié" },
        { type: "text", title: "Spotify", text: "Nuit" },
        { type: "text", title: "Amazon Music", text: "Son" }
    ]);
});

test("refuses failed, invalid, oversized and mismatched profile objects without replaying older output", async () => {
    const f = fixture({ enabled: true });
    f.handle(() => response(body([{ type: "github", name: "Ancien" }])));
    f.menu.onPress(menuContext);
    await flush();
    for (const item of [
        { status: 403, ok: false, text() { assert.fail("failed body read"); } },
        response(body([{ type: "github", name: "Mauvais" }], otherUser)),
        response({ user: { id: userId }, connections: [] }),
        { status: 200, ok: true, text: () => "x".repeat(132_000) },
        response(body(Array(33).fill({ type: "github", name: "Entier" }))),
        { status: 200, ok: true, text: () => "{" }
    ]) {
        f.handle(() => item);
        f.menu.onPress(menuContext);
        await flush();
    }
    assert.equal(f.pages.length, 1);
    assert.equal(f.pages[0].revoked, true);
    assert.equal(f.notices.length, 6);
    f.pages[0].sections[1].buttons[0].onPress();
    assert.deepEqual(f.copies, []);
});

test("revokes delayed reads on foreground navigation, settings change or an account round trip", async t => {
    for (const change of ["channel", "switch", "disable", "unload"]) await t.test(change, async () => {
        const f = fixture({ enabled: true });
        const barrier = Promise.withResolvers();
        f.handle(() => barrier.promise);
        f.menu.onPress(menuContext);
        assert.equal(f.calls.length, 1);
        switch (change) {
            case "channel": f.place.channelId = alternate; break;
            case "switch": f.switched(otherAccount); f.switched(account); break;
            case "disable": f.set("showConnectionsEnabled", false); break;
            case "unload": f.unload(); break;
        }
        barrier.resolve({ status: 200, ok: true, text() { assert.fail("stale response body read"); } });
        await flush();
        assert.deepEqual(f.pages, []);
        assert.deepEqual(f.notices, []);
    });
});

test("ignores an obsolete profile response and services only the latest requested profile", async () => {
    const f = fixture({ enabled: true });
    const barrier = Promise.withResolvers();
    f.handle(() => barrier.promise);
    f.menu.onPress(menuContext);
    f.menu.onPress({ ...menuContext, id: guild, userId: guild });
    const chosen = { ...menuContext, id: otherUser, userId: otherUser };
    f.menu.onPress(chosen);
    f.menu.onPress(chosen);
    assert.deepEqual(f.calls, [[account, `/users/${userId}/profile`]]);
    f.handle(() => response(body([{ type: "spotify", name: "Dernier compte" }], otherUser)));
    barrier.resolve({ status: 200, ok: true, text() { assert.fail("stale response body read"); } });
    await flush();
    assert.deepEqual(f.calls, [[account, `/users/${userId}/profile`], [account, `/users/${otherUser}/profile`]]);
    assert.equal(f.pages.length, 1);
    assert.deepEqual(f.pages[0].sections[0], { type: "text", title: "Spotify", text: "Dernier compte" });
    assert.deepEqual(f.notices, []);
});

test("checks foreground and menu identity before requests and revokes dismissed page actions", async () => {
    const f = fixture({ enabled: true });
    for (const context of [
        { ...menuContext, id: userId + "/profile" }, { ...menuContext, userId: otherUser },
        { ...menuContext, currentUserId: otherAccount }, { ...menuContext, target: "channel" }
    ]) {
        assert.equal(f.menu.visible(context), false);
        f.menu.onPress(context);
    }
    assert.deepEqual(f.calls, []);
    f.handle(() => response(body([{ type: "github", name: "nom" }])));
    f.menu.onPress(menuContext);
    await flush();
    f.pages[0].onClose();
    f.pages[0].sections[1].buttons[0].onPress();
    assert.deepEqual(f.copies, []);
    f.unload();
    f.unload();
    assert.equal(f.removed, 1);
});

test("requires the scoped profile reader and a revocable page with a close signal", () => {
    const f = fixture();
    const settings = { define() { assert.fail("settings for unavailable native capability"); } };
    assert.equal(registerShowConnections({ ...f.host, settings, discord: { get() {} } }), undefined);
    assert.equal(registerShowConnections({ ...f.host, settings, ui: { ...f.host.ui, supportsRevocablePageOnClose: false } }), undefined);
});
