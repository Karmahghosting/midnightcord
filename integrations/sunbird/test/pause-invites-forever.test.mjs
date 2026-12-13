/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerPauseInvitesForever } from "../pause-invites-forever.mts";

const account = "100000000000000001";
const otherAccount = "100000000000000002";
const guild = "200000000000000001";
const otherGuild = "200000000000000002";
const channel = "300000000000000001";
const otherChannel = "300000000000000002";
const pause = "INVITES_DISABLED";
const existing = ["COMMUNITY", "FUTURE_UNKNOWN_FEATURE"];
const guildPath = "/guilds/" + guild;
const permissionsPath = guildPath + "/permissions/member/" + account;
const menu = { target: "guild", id: guild, guildId: guild, currentUserId: account };
const json = (body, status = 200) => ({ status, ok: status === 200, text: () => JSON.stringify(body) });
const server = (fields = {}) => ({ id: guild, owner_id: account, name: "Communauté", features: existing, ...fields });

function later() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function fixture({ enabled = true, overrides = {} } = {}) {
    const reads = [];
    const writes = [];
    const decisions = [];
    const toasts = [];
    let place = { currentUserId: account, guildId: guild, channelId: channel };
    let action;
    let removed = false;
    let schema;
    let switched;
    let cleanup;
    const options = { pauseInvitesForeverEnabled: enabled };
    const controls = {
        read: () => json(server()),
        write: () => json(server({ features: [...existing, pause] })),
        choose: () => 0
    };
    const host = {
        discord: {
            getForForeground(owner, path) {
                reads.push({ account: owner, path });
                return Promise.resolve(controls.read(path));
            },
            patchForForeground(owner, path, body) {
                writes.push({ account: owner, path, body });
                return Promise.resolve(controls.write());
            }
        },
        settings: { define(spec) { schema = spec; return options; } },
        ui: {
            currentPlace: () => place,
            addMenuAction(spec) { action = spec; return () => { removed = true; }; },
            choose(view) { decisions.push(view); return Promise.resolve(controls.choose()); },
            toast(text) { toasts.push(text); }
        },
        onAccountSwitch(fn) { switched = fn; },
        onUnload(fn) { cleanup = fn; },
        ...overrides
    };
    registerPauseInvitesForever(host);
    function press(context = menu) {
        if (action?.visible(context)) action.onPress(context);
    }
    function set(value) {
        options.pauseInvitesForeverEnabled = value;
        schema.pauseInvitesForeverEnabled.onChange();
    }
    return {
        reads, writes, decisions, toasts, controls, press, set,
        get schema() { return schema; },
        get action() { return action; },
        get removed() { return removed; },
        place(next) { place = { ...place, ...next }; },
        switch(next) { place = { ...place, currentUserId: next }; switched(next); },
        unload() { cleanup(); }
    };
}

test("requires scoped read/write, starts disabled and exposes only the active server menu", async () => {
    const unsupported = fixture({ overrides: { discord: { patchForForeground() {} } } });
    assert.equal(unsupported.action, undefined);
    const f = fixture({ enabled: false });
    assert.equal(f.schema.pauseInvitesForeverEnabled.default, false);
    f.press();
    assert.deepEqual(f.reads, []);
    f.set(true);
    assert.equal(f.action.target, "guild");
    for (const context of [
        { ...menu, id: otherGuild }, { ...menu, guildId: otherGuild }, { ...menu, channelId: otherChannel },
        { ...menu, target: "channel" }, { ...menu, currentUserId: otherAccount }
    ]) {
        assert.equal(f.action.visible(context), false);
        f.action.onPress(context);
    }
    assert.equal(f.action.visible(menu), true);
    f.action.onPress({ ...menu, id: otherGuild });
    assert.deepEqual(f.reads, []);
    f.place({ channelId: null });
    assert.equal(f.action.visible(menu), false);
});

test("writes only after confirmation and preserves every existing feature", async () => {
    const f = fixture();
    const confirmation = later();
    f.controls.choose = () => confirmation.promise;
    f.press();
    await setImmediate();
    assert.deepEqual(f.reads, [{ account, path: guildPath }]);
    assert.deepEqual(f.writes, []);
    assert.match(f.decisions[0].message, /Communauté.*réactivation/);
    assert.equal(f.decisions[0].options[0].danger, true);
    confirmation.resolve(0);
    await setImmediate();
    assert.deepEqual(f.reads, [{ account, path: guildPath }, { account, path: guildPath }]);
    assert.deepEqual(f.writes, [{ account, path: guildPath, body: { features: [...existing, pause] } }]);
    assert.deepEqual(f.toasts, ["Les invitations sont suspendues."]);
});

test("checks the selected account's computed permissions for non-owners", async () => {
    for (const value of ["8", "32", String((1n << 54n) | 32n)]) {
        const f = fixture();
        f.controls.read = path => path === permissionsPath ? json({ permissions: value })
            : json(server({ owner_id: otherAccount }));
        f.press();
        await setImmediate();
        assert.deepEqual(f.reads.map(item => item.path), [guildPath, permissionsPath, guildPath]);
        assert.equal(f.writes.length, 1, value);
    }
    for (const value of ["0", "268435456", "032", "0x20", "32\n", 32, null]) {
        const f = fixture();
        f.controls.read = path => path === permissionsPath ? json({ permissions: value })
            : json(server({ owner_id: otherAccount }));
        f.press();
        await setImmediate();
        assert.deepEqual(f.reads.map(item => item.path), [guildPath, permissionsPath]);
        assert.deepEqual(f.decisions, []);
        assert.deepEqual(f.writes, []);
        assert.match(f.toasts[0], /Gérer le serveur/);
    }
});

test("drops stale confirmation after a different account, guild, channel, unload or an explicit cancel", async () => {
    for (const invalidate of [
        f => f.switch(otherAccount), f => f.place({ guildId: otherGuild }), f => f.place({ channelId: otherChannel }),
        f => f.unload(), f => f.set(false), () => {}
    ]) {
        const f = fixture();
        const confirmation = later();
        f.controls.choose = () => confirmation.promise;
        f.press();
        await setImmediate();
        assert.equal(f.decisions.length, 1);
        invalidate(f);
        confirmation.resolve(f.action.visible(menu) ? 1 : 0);
        await setImmediate();
        assert.equal(f.reads.length, 1);
        assert.deepEqual(f.writes, []);
    }
    const stale = fixture();
    assert.equal(stale.action.visible(menu), true);
    stale.switch(otherAccount);
    stale.switch(account);
    stale.action.onPress(menu);
    assert.equal(stale.reads.length, 0);
});

test("never submits malformed features, a different server, or changed settings", async () => {
    for (const malformed of [
        server({ id: otherGuild }), server({ unavailable: true }), server({ owner_id: null }),
        server({ features: [...existing, "COMMUNITY"] }), server({ features: "COMMUNITY" }),
        server({ features: [...existing, "RAID_ALERTS_DISABLED\n"] }), server({ features: Array(129).fill("X") })
    ]) {
        const f = fixture();
        f.controls.read = () => json(malformed);
        f.press();
        await setImmediate();
        assert.deepEqual(f.decisions, []);
        assert.deepEqual(f.writes, []);
    }
    const f = fixture();
    f.controls.read = () => json(server(f.reads.length === 1 ? {} : { features: [...existing, "RAID_ALERTS_DISABLED"] }));
    f.press();
    await setImmediate();
    assert.match(f.toasts[0], /réglages du serveur ont changé/);
    assert.deepEqual(f.writes, []);
});

test("does not write when the server is already paused or a moderator pauses it before the patch", async () => {
    for (const pausedOn of [1, 2]) {
        const f = fixture();
        f.controls.read = () => json(server(f.reads.length >= pausedOn ? { features: [...existing, pause] } : {}));
        f.press();
        await setImmediate();
        assert.deepEqual(f.writes, []);
        assert.match(f.toasts[0], /déjà en pause/);
    }
});

test("requires the real response to confirm the setting and never retries a refused write", async () => {
    for (const [result, message] of [
        [json({}, 403), /Gérer le serveur/],
        [json({}, 429), /limite les modifications/],
        [json(server()), /n’a pas confirmé/],
        [json(server({ id: otherGuild, features: [...existing, pause] })), /n’a pas confirmé/]
    ]) {
        const f = fixture();
        f.controls.write = () => result;
        f.press();
        await setImmediate();
        assert.equal(f.writes.length, 1);
        assert.match(f.toasts[0], message);
    }
});

test("a retired confirmation cannot unlock a concurrent account-scoped patch", async () => {
    const f = fixture();
    const retired = later();
    const writing = later();
    f.controls.choose = () => f.decisions.length === 1 ? retired.promise : 0;
    f.controls.write = () => writing.promise;
    f.press();
    await setImmediate();
    f.set(false);
    f.set(true);
    f.press();
    await setImmediate();
    assert.equal(f.writes.length, 1);
    retired.resolve(0);
    await setImmediate();
    f.set(false);
    f.set(true);
    f.press();
    await setImmediate();
    assert.equal(f.writes.length, 1);
    assert.equal(f.decisions.length, 2);
    writing.resolve(json(server({ features: [...existing, pause] })));
    await setImmediate();
    assert.deepEqual(f.toasts, []);
    f.unload();
    assert.equal(f.removed, true);
});

test("uses the verified ID when a guild name is unsuitable for a confirmation", async () => {
    const f = fixture();
    f.controls.read = () => json(server({ name: "secret-example@example.invalid" }));
    f.controls.choose = () => 1;
    f.press();
    await setImmediate();
    assert.match(f.decisions[0].message, new RegExp(guild));
    assert.doesNotMatch(f.decisions[0].message, /@example/);
    assert.deepEqual(f.writes, []);
});

test("the native settings button uses the same confirmation and selected server as the guild menu", async () => {
    const f = fixture({ enabled: false });
    f.schema.pauseInvitesForeverOpen.onPress();
    assert.deepEqual(f.reads, []);
    f.set(true);
    f.controls.choose = () => 1;
    f.schema.pauseInvitesForeverOpen.onPress();
    await setImmediate();
    assert.equal(f.decisions.length, 1);
    assert.deepEqual(f.writes, []);
    f.controls.choose = () => 0;
    f.schema.pauseInvitesForeverOpen.onPress();
    await setImmediate();
    assert.deepEqual(f.writes, [{ account, path: guildPath, body: { features: [...existing, pause] } }]);
});
