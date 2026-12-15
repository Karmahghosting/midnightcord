/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerNewGuildSettings } from "../new-guild-settings.mts";

const one = "123456789012345678";
const two = "223456789012345678";
const owner = "323456789012345678";
const guild = "423456789012345678";
const start = Date.parse("2026-12-15T10:00:00.000Z");
const joined = new Date(start + 500).toISOString();
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}) {
    let time = start, account = one, onJoin, onSwitch, onUnload;
    const calls = [], writes = [], values = {}, unconfirmed = options.result ?? "applied";
    const guildCreate = Symbol();
    const member = (id = account, extra = {}) => ({ user: { id }, joined_at: joined, ...extra });
    const defaultResponse = () => ({ ok: true, text: () => JSON.stringify(member()) });
    let respond = defaultResponse;
    const ui = registerNewGuildSettings({
        settings: { define(schema) {
            for (const [field, setting] of Object.entries(schema)) values[field] = setting.default;
            return values;
        } },
        discord: {
            foregroundUser() { return account; },
            async getForForeground(...args) { calls.push(args); return respond(...args); },
            ...(!options.noWriter && {
                async applyNewGuildNotificationsForForeground(...args) { writes.push(args); return unconfirmed; }
            })
        },
        gateway: { guildCreate },
        on(signal, callback) { assert.equal(signal, guildCreate); onJoin = callback; },
        onAccountSwitch(callback) { onSwitch = callback; },
        onUnload(callback) { onUnload = callback; }
    }, options.defaults ?? { enabled: true }, () => time);
    return {
        calls, writes, values, ui,
        member,
        when(clock) { time = clock; },
        onRead(response) { respond = response; },
        emit(extra = {}) { onJoin({ id: guild, owner_id: owner, joined_at: joined, ...extra }); },
        changeAccount(next, beforeSelection = false) {
            if (beforeSelection) onSwitch(next);
            account = next;
            if (!beforeSelection) onSwitch(next);
        },
        unload() { onUnload(); }
    };
}

test("applies only the opted-in, newly joined guild's personal notification preferences", async () => {
    const f = fixture({ defaults: { enabled: true, guild: false, messages: 1 } });
    f.when(start + 1_000);
    f.emit();
    f.emit();
    await flush();
    assert.deepEqual(f.calls, [[one, "/users/@me/guilds/" + guild + "/member"]]);
    assert.deepEqual(f.writes, [[one, guild, joined, {
        muted: false, suppressEveryone: true, suppressRoles: true, suppressHighlights: true,
        muteScheduledEvents: true, messageNotifications: "mentions"
    }]]);
});

test("disabled or incapable hosts never look up membership", async () => {
    const unsupported = fixture({ noWriter: true });
    assert.equal(unsupported.ui, undefined);
    assert.deepEqual(unsupported.values, {});
    const disabled = fixture({ defaults: {} });
    disabled.when(start + 1_000);
    disabled.emit();
    await flush();
    assert.deepEqual(disabled.calls, []);
});

test("ignores reconnect history, not-yet-joined guilds, and servers created by this account", async () => {
    const f = fixture();
    f.when(start + 1_000);
    for (const extra of [
        { joined_at: new Date(start - 100).toISOString() },
        { joined_at: new Date(start + 1_001).toISOString() },
        { joined_at: "invalid" },
        { owner_id: one },
        { owner_id: undefined },
        { pending: true },
        { unavailable: true },
        { lurker: true },
        { member: { pending: true } }
    ]) f.emit(extra);
    f.when(start + 121_000);
    f.emit();
    await flush();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
});

test("a gateway event never substitutes for matching own membership and its join timestamp", async () => {
    for (const makeMember of [
        f => f.member(two),
        f => f.member(one, { guild_id: owner }),
        f => f.member(one, { joined_at: new Date(start).toISOString() }),
        f => f.member(one, { pending: true })
    ]) {
        const f = fixture();
        f.when(start + 1_000);
        f.onRead(() => ({ ok: true, text: () => JSON.stringify(makeMember(f)) }));
        f.emit();
        await flush();
        assert.equal(f.calls.length, 1);
        assert.deepEqual(f.writes, []);
    }
});

test("drops in-flight membership evidence on account switch, even when switching back", async () => {
    const f = fixture();
    let confirm;
    f.onRead(() => new Promise(resolve => { confirm = resolve; }));
    f.when(start + 1_000);
    f.emit();
    f.changeAccount(two, true);
    f.changeAccount(one);
    confirm({ ok: true, text: () => JSON.stringify(f.member()) });
    await flush();
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.writes, []);
});

test("omits the server default level and does not retry an unconfirmed update", async () => {
    const f = fixture({ result: "unconfirmed" });
    f.when(start + 1_000);
    f.emit();
    await flush();
    assert.equal(Object.hasOwn(f.writes[0][3], "messageNotifications"), false);
    f.emit();
    await flush();
    assert.equal(f.writes.length, 1);
    f.unload();
    f.emit();
    assert.equal(f.calls.length, 1);
});
