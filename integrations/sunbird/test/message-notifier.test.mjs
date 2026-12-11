/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerMessageNotifier } from "../message-notifier.mts";
import { isPortableMessageNotifierUsers } from "../portable-settings.mjs";
import preferencesModule from "../preferences.ts";

const userId = "222222222222222221";
const accountId = "222222222222222222";
const target = "222222222222222223";
const activeChannel = "222222222222222224";
const guildId = "222222222222222225";
const messageId = "222222222222222226";
const signal = {};
const original = {
    type: 0, id: messageId, channel_id: target, guild_id: guildId,
    author: { id: userId, global_name: "Alice", username: "alice" }
};

function fixture({ defaults = { enabled: true, users: userId }, prepare = () => {} } = {}) {
    let place = { channelId: activeChannel, guildId: null, currentUserId: accountId };
    let receive;
    let settings;
    let onSwitch;
    let onUnload;
    const values = {};
    const opened = [];
    const notices = [];
    const closed = [];
    const host = {
        gateway: { messageCreate: signal },
        on(event, handler) {
            assert.equal(event, signal);
            assert.equal(receive, undefined);
            receive = handler;
        },
        stores: { async sql() { return [{}]; } },
        settings: {
            define(definitions) {
                settings = definitions;
                for (const [key, spec] of Object.entries(definitions)) values[key] = spec.default;
                return values;
            }
        },
        ui: {
            currentPlace() { return place; },
            notify(notice) {
                notices.push(notice);
                return () => closed.push(notice);
            },
            openUrl(url) { opened.push(url); }
        },
        onAccountSwitch(handler) { onSwitch = handler; },
        onUnload(handler) { onUnload = handler; }
    };
    prepare(host);
    registerMessageNotifier(host, defaults);
    return {
        notices, opened, closed, values,
        registered: Boolean(receive),
        async send(message) {
            receive(message);
            await setImmediate();
        },
        context(next) { place = next; },
        account(next) { onSwitch(next); },
        unload() { onUnload(); },
        set(key, value) { values[key] = value; settings[key].onChange(); }
    };
}

test("the optional bundle requires the typed read subscription and reliable native place", async () => {
    assert.equal(fixture({ prepare(host) { delete host.gateway; } }).registered, false);
    assert.equal(fixture({ prepare(host) { delete host.ui.currentPlace; } }).registered, false);
    assert.equal(fixture({ prepare(host) { delete host.stores; } }).registered, false);
    const native = fixture();
    native.context({ channelId: null, guildId: null });
    await native.send(original);
    native.context({ channelId: "invalid", guildId: null });
    await native.send(original);
    assert.equal(native.notices.length, 0);
    native.context({ channelId: activeChannel, guildId: null });
    await native.send(original);
    assert.equal(native.notices.length, 0);
    native.account(accountId);
    await native.send(original);
    native.context({ channelId: activeChannel, guildId: null, currentUserId: null });
    await native.send(original);
    assert.equal(native.notices.length, 0);
    native.context({ channelId: activeChannel, guildId: null, currentUserId: accountId });
    await native.send(original);
    assert.equal(native.notices.length, 1);
});

test("selected ordinary messages outside the open channel are announced without reading content", async () => {
    const native = fixture({ defaults: {} });
    await native.send(original);
    assert.equal(native.notices.length, 0);
    native.set("messageNotifierEnabled", true);
    native.set("messageNotifierUsers", userId);
    for (const ignored of [
        { ...original, type: 19 }, { ...original, channel_id: activeChannel },
        { ...original, author: { id: accountId } }, { ...original, id: "fake" }, { ...original, id: messageId + "\n" },
        { ...original, guild_id: "../unsafe" }
    ]) await native.send(ignored);
    assert.equal(native.notices.length, 0);
    await native.send({ ...original, get content() { assert.fail("Message content must remain unread"); } });
    await native.send(original);
    assert.equal(native.notices.length, 1);
    assert.equal(native.notices[0].title, "Alice a envoyé un message");
    assert.equal(native.notices[0].body, "Ouvrir le salon");
    assert.deepEqual(native.opened, []);
    native.notices[0].onPress();
    native.notices[0].onPress();
    assert.deepEqual(native.opened, [`discord://-/channels/${guildId}/${target}/${messageId}`]);
});

test("cached foreground identity is verified and cannot outlive visits, switches or unload", async () => {
    const queries = [];
    let resolveResponse;
    const native = fixture({ prepare(host) {
        host.stores = { sql(query, ...args) {
            queries.push({ query, args });
            return new Promise(resolve => { resolveResponse = resolve; });
        } };
    } });
    await native.send(original);
    const pad = id => id.padStart(20, "0");
    assert.deepEqual(queries[0].args, [pad(target) + ":" + pad(messageId), pad(guildId) + ":" + pad(target), guildId, userId, accountId]);
    assert.match(queries[0].query, /WHERE m\.k = \?1/u);
    assert.match(queries[0].query, /\$\.author\.id.+?= \?4/u);
    assert.match(queries[0].query, /AND EXISTS \(SELECT 1 FROM meta/u);

    resolveResponse([]);
    await setImmediate();
    assert.equal(native.notices.length, 0);

    await native.send(original);
    native.context({ channelId: target, guildId, currentUserId: accountId });
    resolveResponse([{ guildName: "Communauté", channelName: "Général" }]);
    await setImmediate();
    assert.equal(native.notices.length, 0);

    native.context({ channelId: activeChannel, guildId: null, currentUserId: accountId });
    await native.send(original);
    native.account("222222222222222227");
    resolveResponse([{ guildName: "Previous account", channelName: "private-name" }]);
    await setImmediate();
    assert.equal(native.notices.length, 0);

    native.account(accountId);
    await native.send(original);
    resolveResponse([{ guildName: "Communauté", channelName: "Général" }]);
    await setImmediate();
    assert.equal(native.notices[0].body, "Ouvrir Communauté #Général");
    native.unload();
    native.notices[0].onPress();
    assert.equal(native.closed.length, 1);
    assert.deepEqual(native.opened, []);
});

test("DM destinations are explicit and notifications cannot grow or open after settings change", async () => {
    const native = fixture();
    const direct = { ...original, guild_id: undefined };
    for (let i = 0; i < 7; i++) await native.send({ ...direct, id: String(BigInt(messageId) + BigInt(i)) });
    assert.equal(native.notices.length, 7);
    assert.equal(native.closed.length, 2);
    native.notices[0].onPress();
    native.notices[2].onPress();
    native.set("messageNotifierUsers", "");
    native.notices[3].onPress();
    assert.deepEqual(native.opened, [`discord://-/channels/@me/${target}/${BigInt(messageId) + 2n}`]);
    assert.equal(native.closed.length, 7);
});

test("the Classic allowlist reaches optional bundle defaults with exact bounded IDs", () => {
    const { readSunbirdPreferencesFromObject } = preferencesModule;
    const users = userId + ", " + accountId;
    const preferences = readSunbirdPreferencesFromObject({ plugins: {
        MessageNotifier: { enabled: true, users, unknown: "ignore" }
    } }, { preserveMissing: true });
    assert.deepEqual(preferences, { MessageNotifier: { enabled: true, users } });
    assert.equal(fixture({ defaults: preferences.MessageNotifier }).values.messageNotifierUsers, users);
    assert.equal(isPortableMessageNotifierUsers(Array(32).fill("18446744073709551615").join(", ")), true);
    for (const bad of [userId + ",", Array(33).fill(userId).join(","), userId + "\n", "18446744073709551616", "00000000000000001", "Alice " + userId])
        assert.equal(isPortableMessageNotifierUsers(bad), false);
});
