/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { registerRandomVoice } from "../random-voice.mts";

const account = "100000000000000001";
const owner = "100000000000000002";
const guild = "200000000000000001";
const current = "300000000000000001";
const studio = "300000000000000002";
const stage = "300000000000000003";
const silent = "300000000000000004";
const rights = (1n << 20n) | (1n << 10n);
const pad = id => id.padStart(20, "0");
const key = (left, right) => pad(left) + ":" + pad(right);
const voice = (user, room) => ({ guild_id: guild, user_id: user, channel_id: room });
const link = id => `discord://-/channels/${guild}/${id}`;
const people = (room, count) => Array.from({ length: count }, (_, i) => voice(String(BigInt(room) * 10n + BigInt(i)), room));

function fixture(t, { preferences, delayed, random = () => 0, visible = true, join } = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "guilds", "members"]) db.exec(`CREATE TABLE ${table}(k TEXT PRIMARY KEY, v TEXT)`);
    function write(table, entry, doc) { db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(entry, JSON.stringify(doc)); }
    function room(id, other = {}) {
        write("channels", key(guild, id), { id, guild_id: guild, type: 2, user_limit: 10, permission_overwrites: [], ...other });
    }
    function server(permissions = rights, afk = null) {
        write("guilds", pad(guild), { properties: { id: guild, owner_id: owner, afk_channel_id: afk },
            roles: [{ id: guild, permissions: permissions.toString() }] });
    }
    room(studio);
    room(stage, { type: 13, user_limit: 0 });
    room(silent);
    server();
    write("meta", "me", { id: account });
    write("members", key(guild, account), { user_id: account, guild_id: guild, roles: [] });

    let clock = 0, schema, button, shortcut;
    const place = { currentUserId: account, guildId: guild, channelId: current };
    const settings = {}, observations = [], hooks = new Map(), opened = [], notices = [], reads = [], switches = [], unloads = [], waits = [], joins = [];
    const plugin = registerRandomVoice({
        platform: "windows",
        ...(join && { discord: { async voice(...args) { joins.push(args); return join(...args); } } }),
        settings: { define(spec) {
            schema = spec;
            for (const [k, item] of Object.entries(spec)) settings[k] = item.default;
            return settings;
        } },
        ui: {
            supportsVisibleChannelDecorationContext: visible,
            currentPlace: () => ({ ...place }),
            addChannelDecoration(options) {
                const observer = { ...options, removed: false };
                observations.push(observer);
                return Object.assign(() => { observer.removed = true; }, { update() {} });
            },
            addAccountButton(spec) { button = spec; return () => { button = undefined; }; },
            addShortcut(spec) { shortcut = spec; return () => { shortcut = undefined; }; },
            openUrl(url) { opened.push(url); },
            toast(text) { notices.push(text); }
        },
        stores: { async sql(query, ...values) {
            reads.push(values);
            if (delayed && values.length === 6) await delayed.promise;
            return db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value])));
        } },
        gateway: { guildCreate: "create", voiceStateUpdate: "voice", voiceStateUpdateBatch: "batch" },
        hook(signal, handler) { hooks.set(signal, handler.after); },
        sleep(ms) { return new Promise(resolve => { if (ms === 250) waits.push(resolve); }); },
        onAccountSwitch(fn) { switches.push(fn); },
        onUnload(fn) { unloads.push(fn); }
    }, { enabled: true, ...preferences }, random, () => clock);
    function draw(id, actor = account, verified = true) {
        const observer = observations.at(-1);
        if (!observer?.removed) observer?.render({ channelId: id, currentUserId: actor, visible: verified });
    }
    return {
        settings, opened, notices, plugin, schema, draw, reads, room, server, place, waits, observations, joins,
        get button() { return button; },
        get shortcut() { return shortcut; },
        async seed(rows = [...people(studio, 4), ...people(stage, 5)]) {
            for (const id of [studio, stage, silent]) draw(id);
            await setImmediate();
            hooks.get("create")({ id: guild, voice_states: rows }, true);
        },
        async release() { waits.shift()?.(); await setImmediate(); },
        async pick(ids = [studio, stage, silent]) {
            button.onPress();
            for (const id of ids) draw(id);
            await this.release();
        },
        set(field, value) { settings[field] = value; schema[field].onChange(); },
        advance(ms) { clock += ms; },
        emit(row) { hooks.get("voice")(row, true); },
        changeOwner() { write("meta", "me", { id: owner }); },
        switchTo(id) { place.currentUserId = id; switches.forEach(fn => fn(id)); },
        unload() { unloads.forEach(fn => fn()); }
    };
}

test("rechecks native visibility on every press and opens a random eligible room only once", async t => {
    const f = fixture(t, { random: () => 0.99 });
    assert.equal(f.plugin.title, "RandomVoice");
    assert.match(f.button.icon, /<svg/);
    assert.equal(f.shortcut, undefined);
    await f.seed();
    f.plugin.buttons[0].onPress();
    f.button.onPress();
    assert.equal(f.waits.length, 1);
    f.draw(studio);
    f.draw(stage);
    f.draw(stage);
    f.draw(silent);
    await f.release();
    assert.deepEqual(f.opened, [link(stage)]);
    assert.deepEqual(f.reads.slice(1), [[account, key(guild, stage), stage, guild, pad(guild), key(guild, account)]]);
    f.schema.randomVoicePick.onPress();
    f.draw(stage, owner);
    f.draw(studio, account, false);
    await f.release();
    assert.equal(f.opened.length, 1);
    assert.equal(f.notices.length, 1);
});

test("supports Classic greater, fewer and exact thresholds, Stage and AFK exclusions, and unlimited rooms", async t => {
    const f = fixture(t);
    await f.seed();
    await f.pick();
    assert.deepEqual(f.opened, [link(studio)]);
    f.set("randomVoiceMembersOperation", "==");
    f.set("randomVoiceMembers", 5);
    await f.pick();
    assert.equal(f.opened.at(-1), link(stage));
    f.set("randomVoiceAvoidStages", true);
    await f.pick();
    assert.equal(f.opened.length, 2);
    f.set("randomVoiceMembersOperation", ">");
    f.set("randomVoiceSpacesOperation", "==");
    f.set("randomVoiceSpaces", 6);
    f.set("randomVoiceLimitOperation", "==");
    f.set("randomVoiceLimit", 10);
    await f.pick();
    assert.equal(f.opened.at(-1), link(studio));
    f.set("randomVoiceAvoidAfk", true);
    f.server(rights, studio);
    await f.pick();
    assert.equal(f.opened.length, 3);
    f.server();
    f.set("randomVoiceSpaces", 5);
    await f.pick();
    assert.equal(f.opened.length, 3);
});

test("ignores hidden, denied, full, empty, already joined or cross-account rooms and tries remaining candidates", async t => {
    for (const reason of ["hidden", "locked", "full", "empty", "joined", "guild", "redacted", "malformed", "permission", "owner"]) {
        const f = fixture(t);
        await f.seed([...(reason === "empty" ? [] : people(studio, 4)), ...people(stage, 4)]);
        if (reason === "hidden") f.room(studio, { hidden: true });
        if (reason === "locked") f.room(studio, { permission_overwrites: [{ id: account, type: 1, allow: "0", deny: "1048576" }] });
        if (reason === "full") f.room(studio, { user_limit: 4 });
        if (reason === "joined") f.emit(voice(account, studio));
        if (reason === "guild") f.room(studio, { guild_id: owner });
        if (reason === "redacted") f.room(studio, { redacted: true });
        if (reason === "malformed") f.room(studio, { user_limit: "10" });
        if (reason === "permission") f.server(1n << 10n);
        if (reason === "owner") f.changeOwner();
        await f.pick();
        assert.deepEqual(f.opened, ["permission", "owner"].includes(reason) ? [] : [link(stage)], reason);
    }
});

test("selection cannot outlive changes to the account, voice occupancy, foreground or filters", async t => {
    for (const reason of ["account", "expiry", "voice", "foreground", "filter", "unload", "disable"]) {
        const delayed = Promise.withResolvers();
        const f = fixture(t, { delayed });
        await f.seed();
        await f.pick([studio]);
        assert.equal(f.reads.at(-1).length, 6);
        if (reason === "account") { f.switchTo(owner); f.switchTo(account); }
        if (reason === "expiry") f.advance(5_000);
        if (reason === "voice") f.emit(voice(account, studio));
        if (reason === "foreground") f.place.channelId = stage;
        if (reason === "filter") f.set("randomVoiceMembers", 0);
        if (reason === "unload") f.unload();
        if (reason === "disable") f.set("randomVoiceEnabled", false);
        delayed.resolve();
        await setImmediate();
        assert.deepEqual(f.opened, [], reason);
    }
});

test("exposes a focused shortcut only by choice and releases the native handles on unload", async t => {
    assert.equal(fixture(t, { visible: false }).plugin, undefined);
    const f = fixture(t, { preferences: { enabled: false } });
    assert.equal(f.button, undefined);
    f.set("randomVoiceEnabled", true);
    await f.seed();
    f.set("randomVoiceShortcut", true);
    assert.deepEqual([f.shortcut.key, f.shortcut.ctrl, f.shortcut.shift], ["y", true, true]);
    const stale = f.shortcut.run;
    f.set("randomVoiceShortcutKey", "r");
    assert.equal(f.shortcut, undefined);
    f.set("randomVoiceShortcutKey", "j");
    assert.equal(f.shortcut.key, "j");
    stale();
    assert.equal(f.waits.length, 0);
    f.shortcut.run();
    f.draw(studio);
    await f.release();
    assert.deepEqual(f.opened, [link(studio)]);
    f.set("randomVoiceShortcut", false);
    assert.equal(f.shortcut, undefined);
    f.unload();
    assert.equal(f.button, undefined);
    assert.ok(f.observations.every(item => item.removed));
});

test("joins the drawn room directly when the host can, and opens it only on request or failure", async t => {
    const f = fixture(t, { random: () => 0.99, join: async () => {} });
    assert.equal(f.settings.randomVoiceJoin, true);
    assert.equal(f.settings.randomVoiceNavigate, false);
    await f.seed();
    await f.pick();
    await setImmediate();
    assert.deepEqual(f.joins, [["join", stage]]);
    assert.deepEqual(f.opened, []);

    f.set("randomVoiceNavigate", true);
    await f.pick();
    await setImmediate();
    assert.equal(f.joins.length, 2);
    assert.deepEqual(f.opened, [link(stage)]);

    f.set("randomVoiceJoin", false);
    await f.pick();
    await setImmediate();
    assert.equal(f.joins.length, 2);
    assert.deepEqual(f.opened, [link(stage), link(stage)]);

    const failing = fixture(t, { random: () => 0.99, join: async () => { throw new Error("not in build"); } });
    await failing.seed();
    await failing.pick();
    await setImmediate();
    assert.equal(failing.joins.length, 1);
    assert.deepEqual(failing.opened, [link(stage)]);
    assert.equal(failing.notices.length, 1);

    const legacy = fixture(t);
    assert.equal("randomVoiceJoin" in legacy.settings, false);
});
