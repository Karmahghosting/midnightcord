/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { registerChannelBadges } from "../channel-badges.mts";
import preferencesModule from "../preferences.ts";

const voice = "111222333444555666";
const thread = "222333444555666777";
const absent = "333444555666777888";
const account = "777888999111222333";

function fixture(defaults, configure = () => {}) {
    let definition;
    let switchAccount;
    let unload;
    const values = {};
    const requests = [];
    const timers = [];
    const instances = [];
    const host = {
        platform: "windows",
        settings: {
            define(schema) {
                definition = schema;
                for (const [key, spec] of Object.entries(schema)) values[key] = spec.default;
                return values;
            }
        },
        ui: {
            addChannelDecoration(options) {
                const instance = { ...options, updates: [], removed: false };
                instances.push(instance);
                return Object.assign(() => { instance.removed = true; }, {
                    update(id) { instance.updates.push(id); }
                });
            }
        },
        stores: {
            sql(sql, ...ids) {
                return new Promise((resolve, reject) => requests.push({ sql, ids, resolve, reject }));
            }
        },
        sleep(ms) { return new Promise(resolve => timers.push({ ms, resolve })); },
        onAccountSwitch(handler) { switchAccount = handler; },
        onUnload(handler) { unload = handler; }
    };
    configure(host);
    const module = registerChannelBadges(host, defaults);
    return {
        module, requests, timers, instances, values,
        render(id) { return instances.at(-1)?.render({ channelId: id }); },
        change(key, value) { values[key] = value; definition[key].onChange(); },
        switchAccount(id) { switchAccount(id); },
        unload() { unload(); }
    };
}

test("batches valid visible IDs, chooses the native badge priority, and retains missing results", async () => {
    const f = fixture();
    f.module.refresh();
    assert.deepEqual(f.instances, []);
    f.change("channelBadgesEnabled", true);
    assert.equal(f.instances[0].side, "end");
    assert.equal(f.render("invalid-channel"), null);
    assert.equal(f.render(voice + "\n"), null);
    assert.equal(f.render(voice), null);
    assert.equal(f.render(thread), null);
    assert.equal(f.render(voice), null);
    assert.equal(f.render(absent), null);
    await setImmediate();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.requests[0].ids, [voice, thread, absent]);
    assert.match(f.requests[0].sql, /WITH requested\(id\) AS \(VALUES \(\?\),\(\?\),\(\?\)\)/u);
    f.requests[0].resolve([
        { id: voice, kind: 2, locked: 1 },
        { id: thread, kind: 11, nsfw: 1, archived: 1 },
        { id: account, kind: 15 }
    ]);
    await setImmediate();
    assert.equal(f.render(voice), "Vocal");
    assert.equal(f.render(thread), "Verrouillé / archivé · NSFW · Fil");
    assert.equal(f.render(absent), null);
    assert.equal(f.requests.length, 1);

    f.change("channelBadgesOneBadgePerChannel", true);
    assert.equal(f.render(thread), "Verrouillé / archivé");
    f.change("channelBadgesShowLocked", false);
    assert.equal(f.render(thread), "NSFW");
    f.change("channelBadgesShowNsfw", false);
    assert.equal(f.render(thread), "Fil");
    assert.equal(f.requests.length, 1);
    f.unload();
    assert.equal(f.instances[0].removed, true);
});

test("clears cached state across accounts, drops old work and limits subsequent reads to the active account", async () => {
    const f = fixture({ enabled: true });
    f.module.refresh();
    f.render(thread);
    await setImmediate();
    f.switchAccount(account);
    assert.equal(f.render(thread), null);
    f.requests[0].resolve([{ id: thread, kind: 11 }]);
    await setImmediate();
    assert.equal(f.render(thread), null);
    assert.deepEqual(f.requests[1].ids, [thread, account]);
    assert.match(f.requests[1].sql, /FROM meta WHERE k = 'me' AND CASE WHEN json_valid[\s\S]*END = \?\)/u);

    f.requests[1].resolve([{ id: thread, kind: 15 }]);
    await setImmediate();
    assert.equal(f.render(thread), "Forum");
    assert.equal(f.timers[0].ms, 60_000);
    f.timers[0].resolve();
    await setImmediate();
    assert.equal(f.instances[0].updates.at(-1), undefined);
    f.render(thread);
    await setImmediate();
    assert.equal(f.requests.length, 3);
    f.change("channelBadgesEnabled", false);
    f.requests[2].reject(new Error("cached protocol error"));
    await setImmediate();
    assert.equal(f.instances[0].removed, true);
    assert.equal(f.render(thread), null);
});

test("short-circuits on host platforms without native channel decoration and without the public read-only cache API", () => {
    assert.equal(fixture({}, host => { host.platform = "linux"; }).module, undefined);
    assert.equal(fixture({}, host => { delete host.stores; }).module, undefined);
    assert.equal(fixture({}, host => { delete host.onAccountSwitch; }).module, undefined);
});

test("the Classic channel type switches gate badges and redraw live without querying again", async () => {
    const { readSunbirdPreferencesFromObject } = preferencesModule;
    const { ChannelBadges } = readSunbirdPreferencesFromObject({ plugins: {
        ChannelBadges: { enabled: true, showVoiceBadge: false, showPublicThreadBadge: false, showNSFWBadge: true, showRulesBadge: false }
    } }, { preserveMissing: true });
    assert.deepEqual(ChannelBadges, { enabled: true, showVoiceBadge: false, showPublicThreadBadge: false, showNSFWBadge: true, showRulesBadge: false });
    const f = fixture(ChannelBadges);
    f.module.refresh();
    assert.equal(f.values.channelBadgesShowVoice, false);
    assert.equal(f.values.channelBadgesShowPublicThread, false);
    assert.equal(f.values.channelBadgesShowPrivateThread, true);
    assert.equal(f.values.channelBadgesShowRules, false);
    f.render(voice);
    f.render(thread);
    await setImmediate();
    f.requests[0].resolve([{ id: voice, kind: 2 }, { id: thread, kind: 11, nsfw: 1, locked: 1 }]);
    await setImmediate();
    assert.equal(f.render(voice), null);
    assert.equal(f.render(thread), null);
    f.change("channelBadgesShowVoice", true);
    f.change("channelBadgesShowPublicThread", true);
    assert.equal(f.render(voice), "Vocal");
    assert.equal(f.render(thread), "Verrouillé / archivé · NSFW · Fil");
    assert.equal(f.requests.length, 1);
});

test("the foreground SDK guard binds the first SQL read and rejects a late response from another account", async () => {
    let active = null;
    const f = fixture({ enabled: true }, host => {
        host.ui.currentPlace = () => ({ channelId: null, guildId: null, currentUserId: active });
    });
    f.module.refresh();
    assert.equal(f.render(voice), null);
    await setImmediate();
    assert.equal(f.requests.length, 0);
    active = account;
    f.render(voice);
    await setImmediate();
    assert.deepEqual(f.requests[0].ids, [voice, account]);
    active = "777888999111222334";
    f.requests[0].resolve([{ id: voice, kind: 2 }]);
    await setImmediate();
    assert.equal(f.render(voice), null);
    await setImmediate();
    assert.deepEqual(f.requests[1].ids, [voice, active]);
    f.requests[1].resolve([{ id: voice, kind: 2 }]);
    await setImmediate();
    assert.equal(f.render(voice), "Vocal");
    active = account;
    assert.equal(f.render(voice), null);
    f.unload();
});

const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));
test("SQLite resolves the native padded keys alongside legacy rows and handles bad JSON independently", { skip: !DatabaseSync }, async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT)");
    db.prepare("INSERT INTO meta VALUES (?,?)").run("me", JSON.stringify({ id: account }));
    const guild = "123456789012345678";
    const padded = id => guild.padStart(20, "0") + ":" + id.padStart(20, "0");
    const insert = db.prepare("INSERT INTO channels VALUES (?,?)");
    insert.run(voice, JSON.stringify({ type: 0 }));
    insert.run(padded(voice), JSON.stringify({ id: voice, guild_id: guild, type: 2 }));
    insert.run(thread, JSON.stringify({ type: 11, nsfw: true, thread_metadata: { archived: true } }));
    insert.run(padded(absent), "{");
    const f = fixture({ enabled: true }, host => {
        host.stores.sql = async (sql, ...ids) => db.prepare(sql).all(...ids);
    });
    f.module.refresh();
    f.switchAccount(account);
    f.render(voice);
    f.render(thread);
    f.render(absent);
    await setImmediate();
    assert.equal(f.render(voice), "Vocal");
    assert.equal(f.render(thread), "Verrouillé / archivé · NSFW · Fil");
    assert.equal(f.render(absent), null);
    f.switchAccount("777888999111222334");
    f.render(voice);
    await setImmediate();
    assert.equal(f.render(voice), null);
});

test("SQLite adds Rules only with exact channel and guild identities in the active cache", { skip: !DatabaseSync }, async t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE guilds(k TEXT PRIMARY KEY, v TEXT)");
    db.prepare("INSERT INTO meta VALUES (?,?)").run("me", JSON.stringify({ id: account }));
    const putChannel = db.prepare("INSERT INTO channels VALUES (?,?)");
    const putGuild = db.prepare("INSERT INTO guilds VALUES (?,?)");
    const pad = id => id.padStart(20, "0");
    const linkedGuild = "411111111111111111";
    const legacyGuild = "422222222222222222";
    const wrongGuildId = "433333333333333333";
    const numericGuild = "444444444444444444";
    const clearedGuild = "455555555555555555";
    const missingIdentityGuild = "466666666666666666";
    const malformedGuild = "477777777777777777";
    const selected = "211111111111111111";
    const legacy = "222222222222222222";
    const conflict = "233333333333333333";
    const mismatchedChannel = "244444444444444444";
    const wrongGuild = "255555555555555555";
    const numeric = "266666666666666666";
    const cleared = "277777777777777777";
    const noIdentity = "288888888888888888";
    const malformed = "299999999999999999";
    const privateId = "301111111111111111";
    const paddedChannel = (guild, id, fields) => putChannel.run(`${pad(guild)}:${pad(id)}`, JSON.stringify(fields));
    const addGuild = (guild, fields) => putGuild.run(pad(guild), JSON.stringify(fields));

    addGuild(linkedGuild, { properties: { id: linkedGuild, rules_channel_id: selected } });
    addGuild(legacyGuild, { id: legacyGuild, rules_channel_id: legacy });
    addGuild(wrongGuildId, { properties: { id: linkedGuild, rules_channel_id: wrongGuild } });
    addGuild(numericGuild, { properties: { id: numericGuild, rules_channel_id: Number(numeric) } });
    addGuild(clearedGuild, { properties: { id: clearedGuild, rules_channel_id: null }, rules_channel_id: cleared });
    addGuild(missingIdentityGuild, { properties: { rules_channel_id: noIdentity } });
    putGuild.run(pad(malformedGuild), "{");

    paddedChannel(linkedGuild, selected, { id: selected, type: 0, nsfw: true });
    putChannel.run(legacy, JSON.stringify({ id: legacy, guild_id: legacyGuild, type: 0 }));
    paddedChannel(legacyGuild, conflict, { id: conflict, guild_id: linkedGuild, type: 0 });
    paddedChannel(linkedGuild, mismatchedChannel, { id: selected, type: 0 });
    paddedChannel(wrongGuildId, wrongGuild, { id: wrongGuild, type: 0 });
    paddedChannel(numericGuild, numeric, { id: numeric, type: 0 });
    paddedChannel(clearedGuild, cleared, { id: cleared, type: 0 });
    paddedChannel(missingIdentityGuild, noIdentity, { id: noIdentity, type: 0 });
    paddedChannel(malformedGuild, malformed, { id: malformed, type: 0 });
    paddedChannel("0", privateId, { id: privateId, guild_id: linkedGuild, type: 0 });

    const queries = [];
    const f = fixture({ enabled: true }, host => {
        host.ui.currentPlace = () => ({ currentUserId: account });
        host.stores.sql = async (sql, ...args) => {
            queries.push({ sql, args });
            return db.prepare(sql).all(...args);
        };
    });
    f.module.refresh();
    for (const id of [selected, legacy, conflict, mismatchedChannel, wrongGuild, numeric, cleared, noIdentity, malformed, privateId]) {
        assert.equal(f.render(id), null);
    }
    await setImmediate();

    assert.equal(f.values.channelBadgesShowRules, true);
    assert.equal(f.render(selected), "NSFW · Règlement · Texte");
    assert.equal(f.render(legacy), "Règlement · Texte");
    for (const id of [conflict, mismatchedChannel, wrongGuild, numeric, cleared, noIdentity, malformed, privateId]) {
        assert.equal(f.render(id), "Texte");
    }
    assert.equal(queries.length, 2);
    assert.match(queries[1].sql, /JOIN guilds g ON g.k = r.key/u);
    assert.equal(queries[1].args.at(-1), account);
    for (const id of [conflict, mismatchedChannel, privateId]) {
        assert.equal(queries[1].args.includes(id), false);
    }
    f.change("channelBadgesShowRules", false);
    assert.equal(f.render(selected), "NSFW · Texte");
    f.change("channelBadgesShowRules", true);
    assert.equal(f.render(selected), "NSFW · Règlement · Texte");
    assert.equal(queries.length, 2);
    f.unload();
});

test("Rules keeps Classic priority and discards a late guild read after switching accounts", async () => {
    const guild = "411111111111111111";
    const f = fixture({ enabled: true, oneBadgePerChannel: true });
    f.switchAccount(account);
    f.module.refresh();
    f.render(thread);
    await setImmediate();
    f.requests[0].resolve([{
        id: thread, docId: thread, keyGuild: guild.padStart(20, "0"), kind: 11, nsfw: 1, locked: 1
    }]);
    await setImmediate();
    assert.deepEqual(f.requests[1].ids, [thread, guild, guild.padStart(20, "0"), account]);
    f.requests[1].resolve([{ id: thread, guild }]);
    await setImmediate();
    assert.equal(f.render(thread), "Verrouillé / archivé");
    f.change("channelBadgesShowLocked", false);
    assert.equal(f.render(thread), "NSFW");
    f.change("channelBadgesShowNsfw", false);
    assert.equal(f.render(thread), "Règlement");
    f.change("channelBadgesShowRules", false);
    assert.equal(f.render(thread), "Fil");
    f.change("channelBadgesShowRules", true);

    f.render(voice);
    await setImmediate();
    f.requests[2].resolve([{ id: voice, docId: voice, guildId: guild, guildType: "text", kind: 2 }]);
    await setImmediate();
    const otherAccount = "777888999111222334";
    f.switchAccount(otherAccount);
    assert.equal(f.render(voice), null);
    f.requests[3].resolve([{ id: voice, guild }]);
    await setImmediate();
    assert.equal(f.render(voice), null);
    assert.deepEqual(f.requests[4].ids, [voice, otherAccount]);
    f.requests[4].resolve([{ id: voice, kind: 2 }]);
    await setImmediate();
    assert.equal(f.render(voice), "Vocal");
    f.unload();
});
