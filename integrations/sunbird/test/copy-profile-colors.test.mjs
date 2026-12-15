/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerCopyProfileColors } from "../copy-profile-colors.mts";

const userId = "123456789012345678";
const accountId = "123456789012345679";
const otherAccount = "123456789012345680";
const menuContext = { target: "user", id: userId, userId, currentUserId: accountId, guildId: "123456789012345686" };
const finish = () => new Promise(resolve => setImmediate(resolve));
const body = (theme_colors = [0, 0xab00ef], id = userId) => ({
    user: { id },
    user_profile: { theme_colors },
    guild_member_profile: { theme_colors: [0xffffff, 0xabcdef] }
});
const response = (value = body(), status = 200) => ({ status, ok: status === 200, json: () => value });

function fixture() {
    let action, schema, onUnload, onAccountSwitch;
    let currentUserId = accountId;
    let get = () => Promise.resolve(response());
    const calls = [];
    const clipboard = [];
    const notices = [];
    const settings = {};
    let removed = 0;
    const host = {
        settings: {
            define(next) {
                schema = next;
                settings.copyProfileColorsEnabled = schema.copyProfileColorsEnabled.default;
                return settings;
            }
        },
        discord: { get(...args) { calls.push(args); return get(); } },
        ui: {
            currentPlace: () => ({ currentUserId }),
            addMenuAction(next) { action = next; return () => { removed++; }; },
            copy: text => clipboard.push(text),
            toast: text => notices.push(text)
        },
        onAccountSwitch: handler => { onAccountSwitch = handler; },
        onUnload: cleanup => { onUnload = cleanup; }
    };
    return {
        host, calls, clipboard, notices,
        get action() { return action; },
        get removed() { return removed; },
        start: defaults => registerCopyProfileColors(host, defaults),
        handleGet(handler) { get = handler; },
        changeAccount(id) { currentUserId = id; },
        reportSwitch(id) { onAccountSwitch(id); },
        enable(enabled) {
            settings.copyProfileColorsEnabled = enabled;
            schema.copyProfileColorsEnabled.onChange(enabled);
        },
        unload() { onUnload(); }
    };
}

test("the opt-in menu performs one exact global profile read and copies the original format, including black", async () => {
    const f = fixture();
    assert.equal(f.start().title, "Couleurs des profils");
    const action = f.action;
    assert.equal(action.target, "user");
    assert.equal(action.visible(menuContext), false);
    action.onPress(menuContext);
    assert.deepEqual(f.calls, []);

    f.enable(true);
    assert.equal(action.visible(menuContext), true);
    assert.deepEqual(f.calls, []);
    f.handleGet(async () => response({
        ...body(),
        get private_data() { throw new Error("unrelated field accessed"); }
    }));
    action.onPress(menuContext);
    action.onPress(menuContext);
    await finish();
    assert.deepEqual(f.calls, [[`/users/${userId}/profile`]]);
    assert.deepEqual(f.clipboard, ["Primary-color #000000, Secondary-Color #ab00ef"]);
    assert.deepEqual(f.notices, ["Couleurs du profil copiées."]);
});

test("the action rejects invalid targets and refuses a missing or mismatched foreground account before requesting", async () => {
    const f = fixture();
    f.start({ enabled: true });
    for (const context of [
        { ...menuContext, target: "channel" },
        { ...menuContext, userId: otherAccount },
        { ...menuContext, id: `${userId}/profile` },
        { ...menuContext, id: "18446744073709551616", userId: "18446744073709551616" },
        { ...menuContext, currentUserId: otherAccount },
        { ...menuContext, currentUserId: null }
    ]) {
        assert.equal(f.action.visible(context), false);
        f.action.onPress(context);
    }
    f.changeAccount(null);
    f.action.onPress(menuContext);
    await finish();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.clipboard, []);
});

test("the copied colors must belong to the requested global profile and be two numeric 24-bit integers", async () => {
    const f = fixture();
    f.start({ enabled: true });
    for (const rejected of [
        response(body([0, 1], otherAccount)),
        response({ user: { id: userId }, guild_member_profile: { theme_colors: [0, 1] } }),
        response(Object.create(body([0, 1]))),
        response(body(["0", 1])),
        response(body([0, null])),
        response(body([0, Infinity])),
        response(body([-1, 0])),
        response(body([0, 0x1000000])),
        response(body([0, 0.1])),
        response(body([0])),
        response(body([0, 1, 2])),
        response(body(Array(2))),
        { status: 403, ok: false, json() { throw new Error("unsuccessful body inspected"); } },
        { status: 200, ok: true, json() { throw new Error("invalid response"); } }
    ]) {
        f.handleGet(async () => rejected);
        f.action.onPress(menuContext);
        await finish();
    }
    assert.deepEqual(f.clipboard, []);
    assert.ok(f.notices.every(notice => !notice.includes("Error")));

    f.handleGet(async () => response(body([0xffffff, 0])));
    f.action.onPress(menuContext);
    await finish();
    assert.deepEqual(f.clipboard, ["Primary-color #ffffff, Secondary-Color #000000"]);
});

test("foreground, switch, disable or unload changes revoke pending clipboard access", async () => {
    for (const invalidate of [
        f => f.changeAccount(otherAccount),
        f => { f.reportSwitch(otherAccount); f.reportSwitch(accountId); },
        f => { f.enable(false); f.enable(true); },
        f => f.unload()
    ]) {
        const f = fixture();
        f.start({ enabled: true });
        let complete;
        let parsed = 0;
        f.handleGet(() => new Promise(resolve => { complete = resolve; }));
        f.action.onPress(menuContext);
        invalidate(f);
        complete({ status: 200, ok: true, json() { parsed++; return body(); } });
        await finish();
        assert.equal(parsed, 0);
        assert.deepEqual(f.clipboard, []);
        assert.deepEqual(f.notices, []);
    }

    const f = fixture();
    f.start({ enabled: true });
    f.handleGet(async () => ({
        status: 200, ok: true,
        json() { f.changeAccount(otherAccount); return body(); }
    }));
    f.action.onPress(menuContext);
    await finish();
    assert.deepEqual(f.clipboard, []);
    f.unload();
    assert.equal(f.removed, 1);
    assert.equal(f.action.visible(menuContext), false);
});

test("the module stays unavailable without a positively tracked account capability", () => {
    for (const capability of ["currentPlace", "addMenuAction", "copy"]) {
        const f = fixture();
        delete f.host.ui[capability];
        assert.equal(f.start({ enabled: true }), undefined);
        assert.equal(f.action, undefined);
    }
    const f = fixture();
    delete f.host.discord.get;
    assert.equal(f.start({ enabled: true }), undefined);
    assert.deepEqual(f.calls, []);
});

test("the verified runtime issues the read for the menu’s exact foreground account and never falls back", async () => {
    const f = fixture();
    const reads = [];
    let owner = accountId;
    let allowed = true;
    f.host.discord.foregroundUser = () => owner;
    f.host.discord.canReadForForeground = path => path === `/users/${userId}/profile` && allowed;
    f.host.discord.getForForeground = async (account, path) => {
        reads.push([account, path]);
        if (reads.length === 2) throw new Error("session changed at dispatch");
        return response();
    };
    f.start({ enabled: true });

    owner = otherAccount;
    assert.equal(f.action.visible(menuContext), false);
    f.action.onPress(menuContext);
    owner = accountId;
    allowed = false;
    f.action.onPress(menuContext);
    await finish();
    assert.deepEqual(reads, []);

    allowed = true;
    f.action.onPress(menuContext);
    await finish();
    f.action.onPress(menuContext);
    await finish();
    assert.deepEqual(reads, Array(2).fill([accountId, `/users/${userId}/profile`]));
    assert.deepEqual(f.clipboard, ["Primary-color #000000, Secondary-Color #ab00ef"]);
    assert.deepEqual(f.calls, []);
});

test("an SDK that identifies foreground accounts requires its matching scoped transport", () => {
    const f = fixture();
    f.host.discord.foregroundUser = () => accountId;
    assert.equal(f.start({ enabled: true }), undefined);
    assert.deepEqual(f.calls, []);
});
