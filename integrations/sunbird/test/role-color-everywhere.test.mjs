/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerRoleColorEverywhere } from "../role-color-everywhere.mts";

const account = "123456789012345679";
const otherAccount = "223456789012345679";
const guildId = "323456789012345679";
const channelId = "423456789012345680";
const messageId = "523456789012345681";
const authorId = "623456789012345682";
const secondaryRole = "723456789012345682";
const primaryRole = "823456789012345682";
const thirdRole = "923456789012345682";
const untintedRole = "1023456789012345682";
const guildRoles = [
    { id: secondaryRole, position: 2, color: 0x112233 },
    { id: primaryRole, position: 3, colors: { primary_color: 0x123456, secondary_color: 0xfedcba } },
    { id: untintedRole, position: 5, colors: { primary_color: 0 } },
    { id: thirdRole, position: 10, color: 0x654321 }
];
const nativeContext = { currentUserId: account, channelId, messageId };

function fixture(t, { enabled = true, colorChatMessages = true, messageSaturation, hold } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY,v BLOB);"
        + " CREATE TABLE guilds(k TEXT PRIMARY KEY,v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY,v BLOB);"
        + " CREATE TABLE members(k TEXT PRIMARY KEY,v BLOB);");
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, Buffer.from(JSON.stringify(value)));
    const pad = id => id.padStart(20, "0");
    const pair = (first, second) => pad(first) + ":" + pad(second);
    const setOwner = id => put("meta", "me", { id });
    const setGuild = value => put("guilds", pad(guildId), { properties: { id: guildId }, roles: guildRoles, ...value });
    const setChannel = value => put("channels", pair(guildId, channelId), { id: channelId, guild_id: guildId, type: 0, ...value });
    const setMessage = value => put("messages", pair(channelId, messageId),
        { id: messageId, channel_id: channelId, guild_id: guildId, author: { id: authorId }, type: 19, ...value });
    const setMember = value => put("members", pair(guildId, authorId), { user_id: authorId, roles: [secondaryRole, primaryRole, untintedRole], ...value });
    setOwner(account);
    setGuild();
    setChannel();
    setMessage();
    setMember();

    let hooks, onSwitch, onUnload, renderer, memberRenderer, timer;
    const redraws = [];
    let place = { currentUserId: account, channelId, guildId };
    let removals = 0;
    let updates = 0;
    const settings = {};
    const queries = [];
    let plan;
    const module = registerRoleColorEverywhere({
        sleep() { timer = Promise.withResolvers(); return timer.promise; },
        settings: { define(schema) {
            hooks = schema;
            for (const [key, spec] of Object.entries(schema)) settings[key] = spec.default;
            return settings;
        } },
        stores: { async sql(query, ...args) {
            queries.push(args);
            const bindings = Object.fromEntries(args.map((value, index) => ["?" + (index + 1), value]));
            plan ??= db.prepare("EXPLAIN QUERY PLAN " + query).all(bindings).map(row => row.detail);
            const rows = db.prepare(query).all(bindings);
            await hold?.();
            return rows;
        } },
        ui: {
            currentPlace: () => ({ ...place }),
            addMemberDecoration(spec) {
                memberRenderer = spec.render;
                return Object.assign(() => { memberRenderer = undefined; }, { update(id) { redraws.push(id); } });
            },
            addMessageAccessory(spec) {
                assert.equal(spec.placement, "content");
                renderer = spec.render;
                const remove = () => { renderer = undefined; removals++; };
                remove.update = () => { updates++; };
                return remove;
            }
        },
        onAccountSwitch(callback) { onSwitch = callback; },
        onUnload(callback) { onUnload = callback; }
    }, { enabled, colorChatMessages, messageSaturation });
    module.refresh();

    return {
        queries, hooks, setOwner, setGuild, setChannel, setMessage, setMember,
        member(id = authorId) { return memberRenderer?.({ userId: id }); },
        tick() { timer.resolve(); }, redraws,
        render(context) { return renderer?.({ ...nativeContext, ...context }); },
        setPlace(value) { place = value; },
        change(key, value) { settings[key] = value; hooks[key].onChange(); },
        switchTo(value) { onSwitch(value); },
        unload() { onUnload(); },
        get updates() { return updates; }, get removals() { return removals; }, get plan() { return plan; }
    };
}

test("resolves only visible list members and drops the server tint outside its scope", async t => {
    const env = fixture(t);
    assert.equal(env.member(), undefined);
    env.change("roleColorEverywhereMembers", true);
    assert.equal(env.member(), null);
    assert.equal(env.member(), null);
    await setImmediate();
    assert.equal(env.queries.length, 1);
    assert.deepEqual(env.redraws, [authorId]);
    assert.deepEqual(env.member(), { text: "●", color: 0xff123456 });
    env.setPlace({ currentUserId: account, channelId, guildId: null });
    assert.equal(env.member(), null);
    env.tick();
    await setImmediate();
    assert.equal(env.redraws.length, 2);
    env.change("roleColorEverywhereEnabled", false);
    assert.equal(env.member(), undefined);
});

test("does not paint a stale role when changing accounts during a list lookup", async t => {
    const wait = Promise.withResolvers();
    const env = fixture(t, { hold: () => wait.promise });
    env.change("roleColorEverywhereMembers", true);
    env.member();
    await setImmediate();
    env.switchTo(null);
    wait.resolve();
    await setImmediate();
    assert.deepEqual(env.redraws, []);
    assert.equal(env.member(), null);
});

test("uses the top colored role assigned to the exact message author", async t => {
    const env = fixture(t);
    assert.equal(env.hooks.roleColorEverywhereIntensity.default, "30");
    assert.deepEqual(await env.render({ currentUserId: null, channelId: null }), { textColor: 0x4d123456 });
    await setImmediate();
    env.setMember({ roles: [secondaryRole, untintedRole] });
    assert.deepEqual(await env.render(), { textColor: 0x4d112233 });
    await setImmediate();
    env.setMember({ roles: [secondaryRole, primaryRole] });
    env.setGuild({ roles: undefined, properties: { id: guildId, roles: Object.fromEntries(
        guildRoles.map(role => [role.id, { ...role, position: 3 }])
    ) } });
    assert.deepEqual(await env.render(), { textColor: 0x4d112233 });
    assert.equal(env.queries.every(args => args[0] === account && args[2] === channelId && args[5] === messageId), true);
    for (const table of ["meta", "channels", "messages", "members", "guilds"])
        assert.ok(env.plan.some(detail => detail.startsWith("SEARCH " + table + " USING INDEX")), env.plan.join("\n"));
});

test("starts off unless the Classic message tint was enabled and keeps intensity within the native choices", async t => {
    const env = fixture(t, { colorChatMessages: false, messageSaturation: 999 });
    assert.equal(env.hooks.roleColorEverywhereEnabled.default, false);
    assert.equal(env.render(), undefined);
    env.change("roleColorEverywhereEnabled", true);
    env.change("roleColorEverywhereIntensity", "100");
    assert.deepEqual(await env.render(), { textColor: 0xff123456 });
    assert.equal(env.updates, 1);
    env.change("roleColorEverywhereIntensity", "0");
    assert.equal(await env.render(), undefined);
    assert.equal(env.queries.length, 1);
    env.change("roleColorEverywhereEnabled", false);
    assert.equal(env.removals, 1);
});

test("rejects messages from another native account or channel and excludes failed sends", async t => {
    const env = fixture(t);
    assert.equal(await env.render({ currentUserId: otherAccount }), undefined);
    assert.equal(await env.render({ channelId: secondaryRole }), undefined);
    assert.equal(await env.render({ message: { id: messageId, channel_id: channelId, state: "SEND_FAILED" } }), undefined);
    env.setPlace({ currentUserId: account, channelId });
    assert.equal(await env.render(), undefined);
    assert.deepEqual(env.queries, []);
    env.setPlace({ currentUserId: account, channelId, guildId });
    assert.equal(await env.render({ message: { id: messageId, author: { id: otherAccount } } }), undefined);
    env.setOwner(otherAccount);
    assert.equal(await env.render(), undefined);
    assert.equal(env.queries.length, 2);
});

test("rejects hidden channels, unavailable guilds and removed messages or members", async t => {
    const env = fixture(t);
    env.setChannel({ flags: 1 << 17 });
    assert.equal(await env.render(), undefined);
    await setImmediate();
    env.setChannel();
    env.setGuild({ unavailable: true });
    assert.equal(await env.render(), undefined);
    await setImmediate();
    env.setGuild();
    env.setMessage({ flags: 1 << 6 });
    assert.equal(await env.render(), undefined);
    await setImmediate();
    env.setMessage({ deleted: true });
    assert.equal(await env.render(), undefined);
    await setImmediate();
    env.setMessage();
    env.setMember({ user_id: otherAccount });
    assert.equal(await env.render(), undefined);
    await setImmediate();
    env.setMember();
    assert.deepEqual(await env.render(), { textColor: 0x4d123456 });
});

test("drops cache answers after switching accounts and revokes the native accessory on unload", async t => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const env = fixture(t, { hold: () => pending });
    const started = env.render();
    assert.equal(env.queries.length, 1);
    env.switchTo(otherAccount);
    release();
    assert.equal(await started, undefined);
    assert.equal(env.updates, 1);
    assert.equal(await env.render(), undefined);
    env.unload();
    assert.equal(env.removals, 1);
    assert.equal(env.render(), undefined);
});

test("shares pending reads with native redraws and caps lookups during a large history render", async t => {
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const env = fixture(t, { hold: () => pending });
    const first = env.render();
    assert.equal(env.render(), first);
    let redraw;
    void first.then(() => { redraw = env.render(); });
    const remaining = Array.from({ length: 128 }, (_item, index) => env.render({ messageId: String(BigInt(messageId) + BigInt(index + 1)) }));
    assert.equal(env.queries.length, 128);
    assert.equal(remaining.at(-1), undefined);
    release();
    assert.deepEqual(await first, { textColor: 0x4d123456 });
    assert.equal(redraw, first);
    await Promise.all(remaining);
    await setImmediate();
    assert.deepEqual(await env.render(), { textColor: 0x4d123456 });
    assert.equal(env.queries.length, 129);
});
