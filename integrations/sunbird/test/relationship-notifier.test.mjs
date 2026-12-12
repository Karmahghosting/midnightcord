/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerRelationshipNotifier } from "../relationship-notifier.mts";

const A = "123456789012345678";
const B = "223456789012345678";
const friend = "323456789012345678";
const request = "423456789012345678";
const guild = "523456789012345678";
const group = "623456789012345678";
const key = (table, id) => table === "channels" ? "00000000000000000000:" + id.padStart(20, "0") : id.padStart(20, "0");
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, options = {}) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    const tables = ["meta", "relationships", "guilds", "channels"];
    for (const name of tables) db.exec("CREATE TABLE " + name + "(k TEXT PRIMARY KEY, v BLOB);");
    const insert = new Map(tables.map(name => [name, db.prepare("INSERT OR REPLACE INTO " + name + " VALUES (?, ?)")]));
    function put(table, id, fields, rowKey = key(table, id)) {
        insert.get(table).run(rowKey, Buffer.from(JSON.stringify({ id, ...fields })));
    }
    const erase = (table, id, rowKey = key(table, id)) => db.prepare("DELETE FROM " + table + " WHERE k = ?").run(rowKey);
    const owner = id => put("meta", id, {}, "me");
    owner(A);
    put("relationships", friend, { type: 1, user: { id: friend, global_name: "Mina" } });
    put("relationships", request, { type: 3, user: { id: request, username: "Lucas" } });
    put("guilds", guild, { properties: { id: guild, name: "Les Saisons" } });
    put("channels", group, { type: 3, name: "Les amis" });
    const notifications = [], queries = [], controls = {}, hooks = new Map();
    const available = options.gateway ?? ["ready", "relationshipRemove", "relationshipAdd", "relationshipUpdate", "guildDelete", "guildCreate", "channelDelete", "channelCreate"];
    let schema, onSwitch, dispose, beforeQuery, onSleep, account = A;
    const host = {
        gateway: Object.fromEntries(available.map(name => [name, name])),
        hook(signal, handler) { hooks.set(signal, handler); },
        ui: {
            currentPlace: () => ({ currentUserId: account }),
            notify(message) {
                const shown = { ...message, closed: false };
                notifications.push(shown);
                return () => { shown.closed = true; };
            }
        },
        settings: { define(spec) {
            schema = spec;
            for (const [k, item] of Object.entries(spec)) controls[k] = item.default;
            return controls;
        } },
        stores: { async sql(query, ...args) {
            queries.push({ query, args });
            await beforeQuery?.(query, args);
            const params = Object.fromEntries(args.map((val, i) => [String(i + 1), val]));
            return db.prepare(query).all(params);
        } },
        async sleep(ms) { await onSleep?.(ms); },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { dispose = fn; }
    };
    const module = registerRelationshipNotifier(host, options);
    return {
        module, schema, notifications, queries, hooks, put, erase, owner,
        switch(id, signal = true) { account = id; if (signal) onSwitch?.(account); },
        unload() { dispose?.(); },
        delayQuery(fn) { beforeQuery = fn; },
        delaySleep(fn) { onSleep = fn; },
        fire(name, payload, ok = true) { hooks.get(name)?.after(payload, ok); },
        set(name, value) { controls[name] = value; schema[name].onChange(); }
    };
}

test("RelationshipNotifier is off by default and exposes supported categories in native settings", async t => {
    const f = fixture(t, { gateway: ["relationshipRemove"] });
    assert.equal(f.module.title, "Alertes de relations et de départs");
    assert.equal(f.schema.relationshipNotifierEnabled.default, false);
    assert.ok(f.schema.relationshipNotifierFriends);
    assert.ok(f.schema.relationshipNotifierFriendRequestCancels);
    assert.equal(f.schema.relationshipNotifierServers, undefined);
    assert.equal(f.schema.relationshipNotifierGroups, undefined);
    await tick();
    f.fire("relationshipRemove", { id: friend, type: 1 });
    assert.equal(f.queries.length, 0);
    f.set("relationshipNotifierEnabled", true);
    await tick();
    assert.equal(f.queries.length, 1);
    f.erase("relationships", friend);
    f.fire("relationshipRemove", { id: friend, type: 1 });
    await tick();
    assert.match(f.notifications[0].body, /Mina.*liste d’amis/);
});

test("alerts for verified friend, incoming request, guild and group removals and deduplicates events", async t => {
    const f = fixture(t, { enabled: true, notices: true });
    await tick();
    f.erase("relationships", friend);
    f.erase("relationships", request);
    f.erase("guilds", guild);
    f.erase("channels", group);
    f.fire("relationshipRemove", { id: friend, type: 1 });
    f.fire("relationshipRemove", { id: friend, type: 1 });
    f.fire("relationshipRemove", { id: request, type: 3 });
    f.fire("guildDelete", { id: guild });
    f.fire("channelDelete", { id: group, type: 3 });
    await tick();
    assert.deepEqual(f.notifications.map(x => x.body), [
        "Mina ne figure plus dans ta liste d’amis.",
        "La demande d’ami de Lucas n’est plus en attente.",
        "« Les Saisons » ne figure plus dans tes serveurs.",
        "« Les amis » ne figure plus dans tes groupes privés."
    ]);
    assert.ok(f.notifications.every(x => x.durationMs === 0));
    f.fire("relationshipRemove", { id: friend, type: 1 });
    await tick();
    assert.equal(f.notifications.length, 4);
    f.unload();
    assert.ok(f.notifications.every(x => x.closed));
});

test("suppresses temporary outages, failures, wrong channel types and invisible relationship removals", async t => {
    const f = fixture(t, { enabled: true });
    await tick();
    f.erase("guilds", guild);
    f.erase("channels", group);
    f.erase("relationships", request);
    f.fire("guildDelete", { id: guild, unavailable: true });
    f.fire("channelDelete", { id: group, type: 1 });
    f.fire("relationshipRemove", { id: request, type: 2 });
    f.fire("relationshipRemove", { id: friend, type: 1 });
    f.fire("relationshipRemove", { id: request, type: 3 }, false);
    await tick();
    assert.deepEqual(f.notifications, []);
    f.fire("guildDelete", { id: guild, unavailable: false });
    await tick();
    assert.equal(f.notifications.length, 1);
});

test("updates a verified baseline for additions and retries only while the same foreground state holds", async t => {
    const f = fixture(t, { enabled: true, friendRequestCancels: false });
    const newFriend = "723456789012345678";
    await tick();
    f.put("relationships", newFriend, { type: 1, user: { id: newFriend, username: "Aly" } }, newFriend);
    f.fire("relationshipAdd", { id: newFriend, type: 1 });
    await tick();
    // Raw legacy key must count as present before the cache commits the removal.
    f.delaySleep(ms => {
        assert.equal(ms, 125);
        f.put("relationships", newFriend, { type: 1 }, newFriend);
    });
    f.fire("relationshipRemove", { id: newFriend, type: 1 });
    await tick();
    assert.equal(f.notifications.length, 0);
    assert.ok(f.queries.some(q => q.args.includes(newFriend)));
    f.erase("relationships", request);
    f.fire("relationshipRemove", { id: request, type: 3 });
    f.delaySleep(() => f.erase("relationships", newFriend, newFriend));
    f.fire("relationshipRemove", { id: newFriend, type: 1 });
    await tick();
    assert.equal(f.notifications.length, 1);
    assert.match(f.notifications[0].body, /Aly/);
});

test("checks foreground and cache owner on both sides of async removal and dismisses old banners on switch", async t => {
    const f = fixture(t, { enabled: true });
    await tick();
    f.erase("relationships", friend);
    f.fire("relationshipRemove", { id: friend, type: 1 });
    await tick();
    assert.equal(f.notifications.length, 1);
    f.erase("channels", group);
    f.owner(B);
    f.fire("channelDelete", { id: group, type: 3 });
    await tick();
    assert.equal(f.notifications.length, 1);
    f.owner(A);
    let resolve;
    const gate = new Promise(done => { resolve = done; });
    f.delayQuery(sql => sql.includes("COUNT(*) FROM channels") ? gate : undefined);
    f.fire("channelDelete", { id: group, type: 3 });
    f.owner(B);
    f.switch(B, false);
    resolve();
    await tick();
    assert.equal(f.notifications.length, 1);
    f.switch(B);
    await tick();
    assert.equal(f.notifications[0].closed, true);
});

test("starts watching the foreground only after READY provides the matching account", async t => {
    const f = fixture(t, { enabled: true, servers: false, groups: false });
    f.switch(null, false);
    await tick();
    assert.equal(f.queries.length, 0);
    f.fire("ready", { user: { id: B } });
    f.switch(A, false);
    await tick();
    assert.equal(f.queries.length, 0);
    f.fire("ready", { user: { id: A } });
    await tick();
    assert.equal(f.queries.length, 1);
    f.erase("relationships", friend);
    f.fire("relationshipRemove", { id: friend });
    await tick();
    assert.match(f.notifications[0].body, /Mina/);
});
