/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

import { registerAntiNickname } from "../anti-nickname.mts";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const guildId = "323456789012345678";
const otherGuild = "423456789012345678";
const eventName = "GUILD_MEMBER_UPDATE";
const memberPath = `/guilds/${guildId}/members/${account}`;
const patchPath = `/guilds/${guildId}/members/@me`;
const storage = `anti-nickname:v1:${account}`;
const response = (data, status = 200) => ({ status, ok: status === 200, text: () => JSON.stringify(data) });

function fixture({ enabled, showToast, enrolled = false, missing } = {}) {
    const place = { currentUserId: account, guildId };
    const records = new Map(enrolled ? [[storage, { version: 1, guilds: [guildId] }]] : []);
    const reads = [], writes = [], stored = [], notices = [], dialogs = [];
    const hooks = {};
    let update, action, switchAccount, unload, schema, settings, removed = 0, time = 10_000;
    let nick = "Pseudo visible";
    const host = {
        settings: { define(spec) {
            schema = spec;
            return settings = Object.fromEntries(Object.entries(spec).map(([key, setting]) => [key, setting.default]));
        } },
        storage: {
            get: key => records.get(key),
            set(key, data) { records.set(key, data); stored.push([key, data]); }
        },
        discord: {
            async getForForeground(id, path) {
                reads.push([id, path]);
                return hooks.get ? hooks.get() : response({ user: { id }, nick });
            },
            async patchForForeground(id, path, body) {
                writes.push([id, path, body]);
                if (hooks.patch) return hooks.patch();
                nick = null;
                update({ guild_id: place.guildId, user: { id }, nick });
                return response({ user: { id }, nick });
            }
        },
        gateway: { guildMemberUpdate: eventName },
        on(name, callback) { assert.equal(name, eventName); update = callback; },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; },
        ui: {
            currentPlace: () => ({ ...place }),
            addMenuAction(options) { action = options; return () => { removed++; }; },
            async showSheet(options) { dialogs.push(options); return hooks.confirm ? hooks.confirm() : 0; },
            toast: value => notices.push(value)
        }
    };
    if (missing === "gateway") delete host.gateway;
    if (missing === "patchForForeground") delete host.discord.patchForForeground;
    if (missing === "showSheet") delete host.ui.showSheet;
    const module = registerAntiNickname(host, { enabled, showToast }, () => time);
    const context = (overrides = {}) => ({ target: "guild", id: place.guildId, ...place, ...overrides });
    return {
        module, schema, place, action, records, reads, writes, stored, notices, dialogs, hooks, unload, context,
        get removed() { return removed; },
        set nick(value) { nick = value; },
        advance(ms) { time += ms; },
        enable() { settings.antiNicknameEnabled = true; schema.antiNicknameEnabled.onChange(); },
        disable() { settings.antiNicknameEnabled = false; schema.antiNicknameEnabled.onChange(); },
        switch(id) { place.currentUserId = id; switchAccount(id); },
        async menu() {
            const row = context();
            assert.equal(action.visible(row), true);
            action.onPress(row);
            await setImmediate();
        },
        async settingsButton() {
            schema.antiNicknameConfigureGuild.onPress();
            await setImmediate();
        },
        async signal(data = {}) {
            update({ guild_id: guildId, user: { id: account }, nick, ...data });
            await setImmediate();
        }
    };
}

test("starts off, confirms per-guild enrollment and clears only a later observed exact own nickname", async () => {
    const f = fixture();
    assert.equal(f.module.title, "AntiNickname");
    assert.equal(f.schema.antiNicknameEnabled.default, false);
    assert.equal(f.action.visible(f.context()), false);
    await f.signal();
    f.enable();
    await f.signal();
    assert.deepEqual(f.reads, []);
    await f.settingsButton();
    assert.match(f.dialogs[0].text, /pseudos que tu modifies toi-même/u);
    assert.deepEqual(f.stored, [[storage, { version: 1, guilds: [guildId] }]]);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.writes, []);
    await f.signal({ guild_id: otherGuild });
    await f.signal({ user: { id: otherAccount } });
    await f.signal({ nick: undefined });
    await f.signal({ nick: null });
    assert.deepEqual(f.reads, []);
    await f.signal();
    assert.deepEqual(f.reads, [[account, memberPath]]);
    assert.deepEqual(f.writes, [[account, patchPath, { nick: null }]]);
    assert.equal(f.notices.at(-1), "Pseudo de serveur réinitialisé.");
    await f.signal();
    assert.equal(f.writes.length, 1);
});

test("does not enroll a guild if the menu or confirmation is stale, dismissed or canceled", async () => {
    const stale = fixture({ enabled: true });
    const context = stale.context();
    assert.equal(stale.action.visible(context), true);
    stale.action.onPress(stale.context({ id: otherGuild }));
    stale.action.onPress(context);
    assert.deepEqual(stale.dialogs, []);
    for (const move of [
        tester => { tester.place.guildId = otherGuild; },
        tester => { tester.switch(otherAccount); tester.switch(account); },
        tester => { tester.disable(); tester.enable(); },
        tester => tester.unload()
    ]) {
        const f = fixture({ enabled: true });
        const confirm = Promise.withResolvers();
        f.hooks.confirm = () => confirm.promise;
        await f.menu();
        move(f);
        confirm.resolve(0);
        await setImmediate();
        assert.deepEqual(f.stored, []);
        assert.deepEqual(f.writes, []);
    }
    const canceled = fixture({ enabled: true });
    canceled.hooks.confirm = () => 1;
    await canceled.menu();
    assert.deepEqual(canceled.stored, []);
});

test("does not write upon mismatched reads, changed nicknames or a stale foreground account", async () => {
    for (const payload of [
        response({ user: { id: otherAccount }, nick: "Pseudo visible" }),
        response({ user: { id: account }, guild_id: otherGuild, nick: "Pseudo visible" }),
        response({ user: { id: account }, nick: "Déjà modifié" }),
        response({ user: { id: account }, nick: null }),
        response({}, 403)
    ]) {
        const f = fixture({ enabled: true, enrolled: true });
        f.hooks.get = () => payload;
        await f.signal();
        assert.deepEqual(f.reads, [[account, memberPath]]);
        assert.deepEqual(f.writes, []);
    }
    for (const cancel of [
        tester => { tester.place.guildId = otherGuild; },
        tester => { tester.switch(otherAccount); tester.switch(account); },
        tester => { tester.disable(); tester.enable(); },
        tester => tester.unload()
    ]) {
        const f = fixture({ enabled: true, enrolled: true });
        const get = Promise.withResolvers();
        f.hooks.get = () => get.promise;
        await f.signal();
        cancel(f);
        get.resolve(response({ user: { id: account }, nick: "Pseudo visible" }));
        await setImmediate();
        assert.deepEqual(f.writes, []);
    }
});

test("coalesces repeated events and never resets an older value after a newer nick arrives", async () => {
    const f = fixture({ enabled: true, enrolled: true });
    const get = Promise.withResolvers();
    f.hooks.get = () => get.promise;
    await f.signal();
    await f.signal();
    await f.signal({ nick: "Pseudo plus récent" });
    get.resolve(response({ user: { id: account }, nick: "Pseudo visible" }));
    await setImmediate();
    assert.deepEqual(f.reads, [[account, memberPath]]);
    assert.deepEqual(f.writes, []);

    f.advance(3_001);
    f.nick = "Pseudo plus récent";
    f.hooks.get = undefined;
    await f.signal();
    assert.deepEqual(f.writes, [[account, patchPath, { nick: null }]]);
});

test("discards a queued event after leaving the server and accepts a fresh matching event on return", async () => {
    const f = fixture({ enabled: true, enrolled: true });
    const get = Promise.withResolvers();
    f.hooks.get = () => get.promise;
    await f.signal();
    await f.signal({ nick: "Pseudo récent" });
    f.place.guildId = otherGuild;
    get.resolve(response({ user: { id: account }, nick: "Pseudo visible" }));
    await setImmediate();
    assert.deepEqual(f.writes, []);
    f.advance(3_001);
    f.place.guildId = guildId;
    f.nick = "Pseudo récent";
    f.hooks.get = undefined;
    await f.signal();
    assert.deepEqual(f.writes, [[account, patchPath, { nick: null }]]);
});

test("bounds traffic and never tries another route after rejection", async () => {
    const f = fixture({ enabled: true, enrolled: true });
    f.hooks.patch = () => response({}, 403);
    for (let index = 0; index < 6; index++) {
        f.nick = `Pseudo ${index}`;
        await f.signal();
        f.advance(3_001);
    }
    assert.deepEqual(f.reads, Array(4).fill([account, memberPath]));
    assert.deepEqual(f.writes, Array(4).fill([account, patchPath, { nick: null }]));
    assert.match(f.notices.at(-1), /ne t’autorise pas/u);

    const paused = fixture({ enabled: true, enrolled: true });
    paused.hooks.get = () => response({}, 429);
    await paused.signal();
    paused.advance(4_000);
    await paused.signal();
    assert.equal(paused.reads.length, 1);
    assert.deepEqual(paused.writes, []);
});

test("can disable an enrolled guild without affecting another account or exposing the nickname in a toast", async () => {
    const f = fixture({ enabled: true, enrolled: true, showToast: false });
    f.switch(otherAccount);
    await f.signal({ user: { id: otherAccount } });
    assert.deepEqual(f.reads, []);
    f.switch(account);
    await f.signal();
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.notices, []);
    await f.menu();
    assert.deepEqual(f.stored, [[storage, { version: 1, guilds: [] }]]);
    assert.deepEqual(f.dialogs.at(-1).options, ["Désactiver ici", "Annuler"]);
    f.advance(60_001);
    f.nick = "Un autre pseudo";
    await f.signal();
    assert.equal(f.writes.length, 1);
    for (const missing of ["gateway", "patchForForeground", "showSheet"]) assert.equal(fixture({ missing }).module, undefined);
});
