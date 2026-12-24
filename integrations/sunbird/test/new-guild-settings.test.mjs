/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerNewGuildSettings } from "../new-guild-settings.mts";

const one = "123456789012345678";
const two = "223456789012345678";
const owner = "323456789012345678";
const guild = "423456789012345678";
const context = { target: "guild", id: guild, guildId: guild, currentUserId: one };
const start = Date.parse("2026-12-15T10:00:00.000Z");
const joined = new Date(start + 500).toISOString();
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(options = {}) {
    let time = start, account = one, onJoin, onApproval, onSwitch, onUnload, menu, removed = 0;
    const titles = [], definitions = {};
    const calls = [], writes = [], values = {}, unconfirmed = options.result ?? "applied";
    const guildCreate = Symbol();
    const guildJoinRequestUpdate = Symbol();
    const member = (id = account, extra = {}) => ({ user: { id }, joined_at: joined, ...extra });
    const defaultResponse = () => ({ ok: true, text: () => JSON.stringify(member()) });
    let respond = defaultResponse;
    const ui = registerNewGuildSettings({
        settings: { define(schema) {
            Object.assign(definitions, schema);
            for (const [field, setting] of Object.entries(schema)) values[field] = setting.default;
            return values;
        } },
        ui: {
            addMenuAction(action) {
                if (options.menuUnsupported) throw new Error("not available");
                menu = action;
                return () => { removed++; };
            },
            toast(text) { titles.push(text); }
        },
        discord: {
            foregroundUser() { return account; },
            ...(options.mobilePush && { supportsNewGuildMobilePush: true }),
            async getForForeground(...args) { calls.push(args); return respond(...args); },
            ...(!options.noWriter && {
                async applyNewGuildNotificationsForForeground(...args) {
                    writes.push(args);
                    return options.apply ? options.apply(...args) : unconfirmed;
                }
            })
        },
        gateway: { guildCreate, ...(options.approvals && { guildJoinRequestUpdate }) },
        on(signal, callback) {
            if (signal === guildJoinRequestUpdate) onApproval = callback;
            else { assert.equal(signal, guildCreate); onJoin = callback; }
        },
        onAccountSwitch(callback) { onSwitch = callback; },
        onUnload(callback) { onUnload = callback; }
    }, options.defaults ?? { enabled: true }, () => time);
    return {
        calls, writes, values, ui, menu, titles,
        removed: () => removed,
        set(field, value) { values[field] = value; definitions[field].onChange(); },
        member,
        when(clock) { time = clock; },
        onRead(response) { respond = response; },
        emit(extra = {}) { onJoin({ id: guild, owner_id: owner, joined_at: joined, ...extra }); },
        approve(extra = {}) { onApproval({ guild_id: guild, status: "APPROVED", request: { user_id: one }, ...extra }); },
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

test("an approved request uses the actual membership time and deduplicates approval and guild events", async () => {
    const f = fixture({ approvals: true });
    f.when(start + 1_000);
    f.approve({ request: { user_id: one, guild_id: guild, created_at: new Date(start - 86400000).toISOString() } });
    f.approve();
    await flush();
    f.emit();
    f.approve();
    await flush();
    assert.deepEqual(f.calls, [[one, "/users/@me/guilds/" + guild + "/member"]]);
    assert.deepEqual(f.writes[0].slice(0, 3), [one, guild, joined]);
    assert.equal(f.writes.length, 1);
    assert.equal(f.menu.visible(context), true);
    f.when(start + 120_501);
    assert.equal(f.menu.visible(context), false);
});

test("an approval never replays an unconfirmed guild write, even if the approval read finishes last", async () => {
    const f = fixture({ approvals: true, result: "unconfirmed" });
    const waiting = Promise.withResolvers();
    f.when(start + 1_000);
    f.onRead(() => waiting.promise);
    f.approve();
    f.onRead(() => ({ ok: true, text: () => JSON.stringify(f.member()) }));
    f.emit();
    await flush();
    waiting.resolve({ ok: true, text: () => JSON.stringify(f.member()) });
    await flush();
    f.approve();
    await flush();
    assert.equal(f.calls.length, 2);
    assert.equal(f.writes.length, 1);
    assert.equal(f.menu.visible(context), false);
});

test("only the current account's approved application to one valid guild can trigger a read", async () => {
    const f = fixture({ approvals: true });
    f.when(start + 1_000);
    for (const extra of [
        { request: { user_id: two } }, { request: { user_id: one, guild_id: two } }, { request: null },
        { status: "PENDING" }, { status: "REJECTED" }, { guild_id: "@me" }, { guild_id: null }
    ]) f.approve(extra);
    f.set("newGuildSettingsEnabled", false);
    f.approve();
    await flush();
    assert.equal(f.calls.length, 0);
    assert.equal(f.writes.length, 0);
});

test("an approval without matching, current and recent membership is ignored", async () => {
    for (const extra of [
        { user: { id: two } }, { guild_id: two }, { pending: true }, { pending: "false" },
        { joined_at: "invalid" }, { joined_at: new Date(start - 1).toISOString() }, { joined_at: new Date(start + 1_001).toISOString() }
    ]) {
        const f = fixture({ approvals: true });
        f.when(start + 1_000);
        f.onRead(() => ({ ok: true, text: () => JSON.stringify(f.member(one, extra)) }));
        f.approve();
        await flush();
        assert.equal(f.writes.length, 0);
        assert.equal(f.menu.visible(context), false);
    }
});

test("pending approvals expire and are discarded on account, preferences or lifecycle changes", async () => {
    for (const invalidate of [f => { f.changeAccount(two); f.changeAccount(one); }, f => f.set("newGuildSettingsMute", false),
        f => f.when(start + 121_000), f => f.unload()]) {
        const f = fixture({ approvals: true });
        const waiting = Promise.withResolvers();
        f.when(start + 1_000);
        f.onRead(() => waiting.promise);
        f.approve();
        invalidate(f);
        waiting.resolve({ ok: true, text: () => JSON.stringify(f.member()) });
        await flush();
        assert.equal(f.calls.length, 1);
        assert.equal(f.writes.length, 0);
    }
});

test("the guild menu explicitly reapplies changed preferences after a fresh scoped membership read", async () => {
    const f = fixture();
    assert.equal(f.menu.target, "guild");
    assert.equal(f.menu.visible(context), false);
    f.when(start + 1_000);
    f.emit();
    assert.equal(f.menu.visible(context), false);
    await flush();
    assert.equal(f.menu.visible(context), true);
    f.set("newGuildSettingsMute", false);
    f.set("newGuildSettingsMessages", "2");
    f.menu.onPress(context);
    assert.equal(f.calls.length, 1, "old menu revoked on settings change");
    assert.equal(f.menu.visible(context), true);
    assert.equal(f.calls.length, 1, "opening a menu never reads or writes");
    f.menu.onPress(context);
    f.menu.onPress(context);
    assert.equal(f.menu.visible(context), false);
    await flush();
    assert.deepEqual(f.calls, [[one, "/users/@me/guilds/" + guild + "/member"], [one, "/users/@me/guilds/" + guild + "/member"]]);
    assert.equal(f.writes.length, 2);
    assert.deepEqual(f.writes[1], [one, guild, joined, {
        muted: false, suppressEveryone: true, suppressRoles: true, suppressHighlights: true,
        muteScheduledEvents: true, messageNotifications: "none"
    }]);
    assert.equal(f.titles.length, 1);
    assert.match(f.titles[0], /appliquées/u);
    f.unload();
    assert.equal(f.removed(), 1);
    assert.equal(f.menu.visible(context), false);
});

test("menu visibility and activation reject mismatched contexts, expired joins and account changes", async () => {
    const f = fixture();
    f.when(start + 1_000);
    f.emit();
    await flush();
    for (const extra of [{ target: "channel" }, { id: owner }, { guildId: owner }, { currentUserId: two }, { currentUserId: null }]) {
        assert.equal(f.menu.visible(context), true);
        f.menu.onPress({ ...context, ...extra });
        assert.equal(f.menu.visible({ ...context, ...extra }), false);
    }
    assert.equal(f.menu.visible(context), true);
    f.when(start + 120_501);
    f.menu.onPress(context);
    assert.equal(f.menu.visible(context), false);
    assert.equal(f.calls.length, 1);
    const rejoined = new Date(start + 120_501).toISOString();
    f.onRead(() => ({ ok: true, text: () => JSON.stringify(f.member(one, { joined_at: rejoined })) }));
    f.emit({ joined_at: rejoined });
    await flush();
    assert.equal(f.menu.visible(context), true);
    f.changeAccount(two);
    f.changeAccount(one);
    f.menu.onPress(context);
    assert.equal(f.menu.visible(context), false);
    assert.equal(f.calls.length, 2);
    assert.equal(f.writes.length, 2);
});

test("an invalid member or a stale in-flight manual read never alters preferences", async () => {
    for (const invalidate of [f => f.set("newGuildSettingsEnabled", false), f => f.set("newGuildSettingsRoles", false),
        f => f.when(start + 121_000), f => f.changeAccount(two), f => f.unload(), null]) {
        const f = fixture();
        f.when(start + 1_000);
        f.emit();
        await flush();
        let resume;
        f.onRead(() => new Promise(resolve => { resume = resolve; }));
        assert.equal(f.menu.visible(context), true);
        f.menu.onPress(context);
        invalidate?.(f);
        resume({ ok: true, text: () => JSON.stringify(f.member(invalidate ? one : two)) });
        await flush();
        assert.equal(f.calls.length, 2);
        assert.equal(f.writes.length, 1);
        assert.equal(f.titles.length, invalidate ? 0 : 1);
    }
});

test("manual updates report refused and uncertain results without replay or disclosure", async () => {
    for (const outcome of ["refused", "unconfirmed", "error"]) {
        let count = 0;
        const f = fixture({ apply() {
            if (++count === 1) return "applied";
            if (outcome === "error") throw new Error("private");
            return outcome;
        } });
        f.when(start + 1_000);
        f.emit();
        await flush();
        assert.equal(f.menu.visible(context), true);
        f.menu.onPress(context);
        await flush();
        assert.equal(f.titles.length, 1);
        assert.doesNotMatch(f.titles[0], /private/u);
        assert.match(f.titles[0], outcome === "refused" ? /refusé/u : /pas confirmé/u);
        assert.equal(f.menu.visible(context), outcome === "refused");
        f.emit();
        await flush();
        assert.equal(f.writes.length, 2);
    }
});

test("unsupported guild menus leave automatic application intact", async () => {
    const f = fixture({ menuUnsupported: true });
    f.when(start + 1_000);
    f.emit();
    await flush();
    assert.equal(f.menu, undefined);
    assert.equal(f.writes.length, 1);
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
        assert.equal(f.menu.visible(context), false);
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

test("mobile push follows Classic only on a fork that accepts it", async () => {
    const legacy = fixture();
    assert.equal(legacy.values.newGuildSettingsMobilePush, undefined);
    legacy.when(start + 1_000);
    legacy.emit();
    await flush();
    assert.equal("muteMobilePush" in legacy.writes[0][3], false);

    const f = fixture({ mobilePush: true });
    assert.equal(f.values.newGuildSettingsMobilePush, true);
    f.set("newGuildSettingsMobilePush", false);
    f.when(start + 1_000);
    f.emit();
    await flush();
    assert.equal(f.writes[0][3].muteMobilePush, false);
    const muted = fixture({ mobilePush: true, defaults: { enabled: true, mobilePush: true } });
    muted.when(start + 1_000);
    muted.emit();
    await flush();
    assert.equal(muted.writes[0][3].muteMobilePush, true);
});
