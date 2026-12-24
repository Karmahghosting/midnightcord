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
const historyLifetime = 30 * 60_000;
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
    const notifications = [], queries = [], controls = {}, hooks = new Map(), requests = [], stopped = [];
    const historyPages = [], historyTimers = [], toasts = [];
    const available = options.gateway ?? ["ready", "relationshipRemove", "relationshipAdd", "relationshipUpdate", "guildDelete", "guildCreate", "channelDelete", "channelCreate"];
    let schema, onSwitch, dispose, beforeQuery, onSleep, account = A;
    let clock = Date.UTC(2026, 11, 12, 12);
    const host = {
        storage: options.storage,
        gateway: Object.fromEntries(available.map(name => [name, name])),
        hook(signal, handler) { hooks.set(signal, handler); },
        ...(options.requests && { discord: { onRequest(filter, handler) {
            const entry = { filter, handler };
            requests.push(entry);
            return () => { stopped.push(entry); };
        } } }),
        ui: {
            currentPlace: () => ({ currentUserId: account }),
            notify(message) {
                const shown = { ...message, closed: false };
                notifications.push(shown);
                return () => { shown.closed = true; };
            },
            ...(options.nativeHistory && {
                supportsRevocablePageOnClose: true,
                openRevocablePage(spec) {
                    const shown = { ...spec, revoked: false };
                    historyPages.push(shown);
                    return { revoke() { if (!shown.revoked) { shown.revoked = true; shown.onClose(); } } };
                },
                toast(text) { toasts.push(text); }
            })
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
        async sleep(ms) {
            if (options.nativeHistory && ms === historyLifetime) {
                const timer = Promise.withResolvers();
                historyTimers.push(timer);
                return timer.promise;
            }
            await onSleep?.(ms);
        },
        onAccountSwitch(fn) { onSwitch = fn; },
        onUnload(fn) { dispose = fn; }
    };
    const module = registerRelationshipNotifier(host, options, () => clock);
    if (options.offline) controls.relationshipNotifierOffline = true;
    return {
        module, schema, notifications, queries, hooks, put, erase, owner, historyPages, historyTimers, toasts, requests, stopped,
        send(method, path) {
            for (const { filter, handler } of requests) if (filter.method === method && path.startsWith(filter.pathPrefix)) handler({ method, path });
        },
        switch(id, signal = true) { account = id; if (signal) onSwitch?.(account); },
        unload() { dispose?.(); },
        delayQuery(fn) { beforeQuery = fn; },
        delaySleep(fn) { onSleep = fn; },
        fire(name, payload, ok = true) { hooks.get(name)?.after(payload, ok); },
        set(name, value) { controls[name] = value; schema[name].onChange(); },
        openHistory() { schema.relationshipNotifierOpenHistory.onPress(); },
        advance(ms) { clock += ms; }
    };
}

test("offline comparison needs matching READY and cache and stores no display names", async t => {
    const storage = new Map();
    const f = fixture(t, { enabled: true, storage });
    await tick();
    assert.equal(storage.size, 0);
    f.set("relationshipNotifierOffline", true);
    await tick();
    assert.equal(storage.size, 1);
    assert.doesNotMatch([...storage.values()][0], /Mina|Lucas|Saisons/);
    f.unload();
    const next = fixture(t, { enabled: true, storage, offline: true });
    await tick();
    const ready = relationships => next.fire("ready", { user: { id: A }, relationships });
    ready([]);
    await tick();
    assert.equal(next.notifications.length, 0);
    next.erase("relationships", friend);
    next.put("relationships", request, { type: 1 });
    ready(undefined);
    await tick();
    ready([{ id: request, type: 1 }]);
    await tick();
    assert.equal(next.notifications.length, 1);
    assert.match(next.notifications[0].body, /liste : 1.*disparues : 0/);
    ready([{ id: request, type: 1 }]);
    await tick();
    assert.equal(next.notifications.length, 1);
    next.set("relationshipNotifierOffline", false);
    await tick();
    assert.equal(storage.size, 0);
});

test("live removals do not repeat on reconnect and expired or cross-account snapshots are ignored", async t => {
    const storage = new Map();
    const f = fixture(t, { enabled: true, storage, offline: true });
    await tick();
    f.erase("relationships", friend);
    f.fire("relationshipRemove", { id: friend, type: 1 });
    await tick();
    f.fire("ready", { user: { id: A }, relationships: [{ id: request, type: 3 }] });
    await tick();
    assert.equal(f.notifications.length, 1);
    f.advance(8 * 86400_000);
    f.erase("relationships", request);
    f.fire("ready", { user: { id: A }, relationships: [] });
    await tick();
    assert.equal(f.notifications.length, 1);
    f.put("relationships", friend, { type: 1 });
    f.fire("relationshipAdd", { id: friend, type: 1 });
    await tick();
    f.owner(B);
    f.switch(B);
    f.erase("relationships", friend);
    f.fire("ready", { user: { id: B }, relationships: [] });
    await tick();
    assert.equal(f.notifications.length, 1);
});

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

test("the optional native session history reuses only verified friend and incoming request removals", async t => {
    const f = fixture(t, { enabled: true, notices: true, nativeHistory: true });
    t.after(f.unload);
    await tick();
    assert.equal(f.schema.relationshipNotifierHistoryEnabled.default, false);
    assert.equal(f.module.buttons[0].label, "Historique des relations");
    f.openHistory();
    assert.equal(f.historyPages.length, 0);
    assert.match(f.toasts.at(-1), /Active l’historique/);
    f.set("relationshipNotifierHistoryEnabled", true);
    let reads = f.queries.length;
    f.module.buttons[0].onPress();
    assert.equal(f.queries.length, reads);
    assert.match(f.historyPages.at(-1).sections[0].text, /Aucun retrait confirmé/);

    f.fire("relationshipRemove", { id: friend, type: 1 });
    await tick();
    assert.match(f.historyPages.at(-1).sections[0].text, /Aucun retrait confirmé/);
    f.erase("relationships", friend);
    f.fire("relationshipRemove", { id: friend, type: 1 }, false);
    f.erase("relationships", request);
    f.fire("relationshipRemove", { id: request, type: 3 });
    f.erase("guilds", guild);
    f.fire("guildDelete", { id: guild });
    f.erase("channels", group);
    f.fire("channelDelete", { id: group, type: 3 });
    await tick();
    assert.deepEqual(f.historyPages.at(-1).sections.map(section => section.text), [
        "La demande d’ami de Lucas n’est plus en attente."
    ]);

    f.fire("relationshipRemove", { id: friend, type: 1 });
    await tick();
    reads = f.queries.length;
    f.openHistory();
    assert.equal(f.queries.length, reads);
    assert.deepEqual(f.historyPages.at(-1).sections.map(section => section.text), [
        "Mina ne figure plus dans ta liste d’amis.",
        "La demande d’ami de Lucas n’est plus en attente."
    ]);
    assert.ok(f.notifications.every(notice => notice.durationMs === 0));
    assert.equal(f.notifications.length, 4);
});

test("an event verified after new history consent cannot be recorded retroactively", async t => {
    const f = fixture(t, { enabled: true, nativeHistory: true });
    t.after(f.unload);
    await tick();
    for (const [id, type] of [[friend, 1], [request, 3]]) {
        const gate = Promise.withResolvers();
        f.delayQuery(sql => sql.includes("COUNT(*) FROM relationships") ? gate.promise : undefined);
        f.erase("relationships", id);
        f.fire("relationshipRemove", { id, type });
        f.set("relationshipNotifierHistoryEnabled", false);
        f.set("relationshipNotifierHistoryEnabled", true);
        gate.resolve();
        await tick();
        f.openHistory();
        assert.match(f.historyPages.at(-1).sections[0].text, /Aucun retrait confirmé/);
    }
    assert.equal(f.notifications.length, 2);
});

test("the history is capped, paginated, wiped at the deadline, and never starts extra cache reads", async t => {
    const f = fixture(t, { enabled: true, nativeHistory: true });
    t.after(f.unload);
    await tick();
    f.set("relationshipNotifierHistoryEnabled", true);
    for (let index = 0; index < 35; index++) {
        const contact = String(823456789012345678n + BigInt(index));
        f.put("relationships", contact, { type: 1, user: { id: contact, username: "Contact " + index } });
        f.fire("relationshipAdd", { id: contact, type: 1 });
        await tick();
        f.erase("relationships", contact);
        f.fire("relationshipRemove", { id: contact, type: 1 });
        await tick();
    }
    assert.equal(f.historyTimers.length, 1);
    const reads = f.queries.length;
    f.openHistory();
    const oldestShown = [];
    for (let page = 0; page < 4; page++) {
        const current = f.historyPages.at(-1);
        const visible = current.sections.filter(section => section.type === "text");
        assert.equal(visible.length, 8);
        oldestShown.push(...visible.map(section => Number(/Contact (\d+)/.exec(section.text)?.[1])));
        current.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Suivante")?.onPress();
    }
    assert.deepEqual(oldestShown, Array.from({ length: 32 }, (_, index) => 34 - index));
    assert.equal(f.queries.length, reads);
    const last = f.historyPages.at(-1);
    f.advance(historyLifetime + 1);
    f.historyTimers[0].resolve();
    await tick();
    assert.equal(last.revoked, true);
    f.openHistory();
    assert.match(f.historyPages.at(-1).sections[0].text, /Aucun retrait confirmé/);
    await tick();
    assert.equal(f.historyTimers.length, 2);
});

test("revokes the native history on account switches, disable and unload without dismissing unrelated notifications early", async t => {
    const f = fixture(t, { enabled: true, notices: true, nativeHistory: true });
    await tick();
    f.set("relationshipNotifierHistoryEnabled", true);
    f.erase("relationships", friend);
    f.fire("relationshipRemove", { id: friend, type: 1 });
    await tick();
    f.openHistory();
    const a = f.historyPages.at(-1);
    assert.equal(a.revoked, false);
    f.set("relationshipNotifierHistoryEnabled", false);
    assert.equal(a.revoked, true);
    assert.equal(f.notifications[0].closed, false);
    f.set("relationshipNotifierHistoryEnabled", true);
    f.openHistory();
    const b = f.historyPages.at(-1);
    assert.match(b.sections[0].text, /Aucun retrait confirmé/);
    f.switch(B);
    assert.equal(b.revoked, true);
    assert.equal(f.notifications[0].closed, true);
    f.openHistory();
    const c = f.historyPages.at(-1);
    assert.match(c.sections[0].text, /Aucun retrait confirmé/);
    f.unload();
    assert.equal(c.revoked, true);
});

test("removals requested by the user are not announced, like Classic", async t => {
    const f = fixture(t, { enabled: true, requests: true });
    await tick();
    assert.deepEqual(f.requests.map(({ filter }) => filter.pathPrefix), ["/users/@me/relationships/", "/users/@me/guilds/", "/channels/"]);
    f.send("DELETE", "/users/@me/relationships/" + friend);
    f.send("DELETE", "/users/@me/guilds/" + guild);
    f.send("DELETE", "/channels/" + group);
    f.send("DELETE", "/channels/" + request + "/messages/" + friend);
    f.erase("relationships", friend);
    f.erase("relationships", request);
    f.erase("guilds", guild);
    f.erase("channels", group);
    f.fire("relationshipRemove", { id: friend, type: 1 });
    f.fire("relationshipRemove", { id: request, type: 3 });
    f.fire("guildDelete", { id: guild });
    f.fire("channelDelete", { id: group, type: 3 });
    await tick();
    assert.deepEqual(f.notifications.map(x => x.body), ["La demande d’ami de Lucas n’est plus en attente."]);
    f.put("guilds", guild, { properties: { id: guild, name: "Les Saisons" } });
    f.fire("guildCreate", { id: guild });
    await tick();
    f.send("DELETE", "/users/@me/guilds/" + guild);
    f.advance(61_000);
    f.erase("guilds", guild);
    f.fire("guildDelete", { id: guild });
    await tick();
    assert.equal(f.notifications.at(-1).body, "« Les Saisons » ne figure plus dans tes serveurs.");
    f.unload();
    assert.equal(f.stopped.length, 3);
});
