/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { registerLastSeen } from "../last-seen.mts";

const account = "123456789012345678";
const second = "223456789012345678";
const guild = "323456789012345678";
const channel = "423456789012345678";
const author = "523456789012345678";
const messageId = "623456789012345678";
const storageKey = "midnightcord.last-seen.v1:" + account;
const message = { id: messageId, guild_id: guild, channel_id: channel, type: 0, author: { id: author }, content: "Fictional test data" };
const minute = 60 * 1000;
const week = 7 * 24 * 60 * minute;
const tick = () => new Promise(resolve => setImmediate(resolve));
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t, preferences) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE channels(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE messages(k TEXT PRIMARY KEY, v BLOB);");
    const put = (table, key, value) => db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(key, JSON.stringify(value));
    const store = new Map(), queries = [], toasts = [], controls = {};
    let schema, profile, hook, changedAccount, unload, beforeQuery, onWait, removed = 0;
    let place = { currentUserId: account, channelId: channel, guildId: guild };
    let clock = new Date(2026, 11, 12, 12, 34, 56).getTime();
    put("meta", "me", { id: account });
    put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0 });
    const registered = registerLastSeen({
        settings: { define(spec) {
            schema = spec;
            for (const [k, item] of Object.entries(spec)) controls[k] = item.default;
            return controls;
        } },
        gateway: { messageCreate: "messageCreate" },
        hook(signal, handler) { assert.equal(signal, "messageCreate"); hook = handler; },
        stores: { async sql(query, ...args) {
            queries.push(args);
            await beforeQuery?.();
            return db.prepare(query).all(Object.fromEntries(args.map((value, i) => [String(i + 1), value])));
        } },
        storage: store,
        sleep(ms) { return onWait?.(ms); },
        onAccountSwitch(handler) { changedAccount = handler; },
        onUnload(handler) { unload = handler; },
        ui: {
            currentPlace: () => place,
            addProfileSection(spec) { profile = spec; return () => { removed++; }; },
            toast(text) { toasts.push(text); }
        }
    }, preferences, () => clock);
    return {
        registered, schema, profile, store, queries, toasts, get clock() { return clock; }, get removed() { return removed; },
        owner(id) { put("meta", "me", { id }); },
        message(fields = {}) { put("messages", key(channel, messageId), { ...message, ...fields }); },
        channel(fields) { put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0, ...fields }); },
        seen(context = { userId: author, currentUserId: account }) { return profile.render(context); },
        receive(event = message, ok = true) { hook.after(event, ok); },
        select(value) { place = value; },
        account(id) { place = { ...place, currentUserId: id }; changedAccount(id); },
        advance(ms) { clock += ms; },
        afterQuery(handler) { beforeQuery = handler; },
        wait(handler) { onWait = handler; },
        enable(enabled = true) {
            controls.lastSeenEnabled = enabled;
            schema.lastSeenEnabled.onChange();
        },
        language(language) { controls.lastSeenLanguage = language; },
        clear() { schema.lastSeenClear.onPress(); },
        unload() { unload(); }
    };
}

test("LastSeen is opt-in in native settings and renders the observed time in the native profile section", async t => {
    const f = fixture(t);
    assert.equal(f.schema.lastSeenEnabled.default, false);
    assert.equal(f.schema.lastSeenLanguage.default, "en");
    assert.equal(f.profile.title, "Dernière activité visible");
    f.message();
    f.receive();
    await tick();
    assert.deepEqual(f.queries, []);
    assert.equal(f.seen(), null);
    f.enable();
    f.receive();
    await tick();
    assert.deepEqual(f.queries, [[account, key(guild, channel), channel, guild, key(channel, messageId), messageId, author]]);
    assert.deepEqual(f.store.get(storageKey), [{ user: author, at: f.clock }]);
    assert.equal(f.seen(), "Today at 12:34:56 (message in an open channel)");
    f.language("fr");
    assert.equal(f.seen(), "Aujourd’hui à 12:34:56 (message dans un salon consulté)");
    assert.equal(f.seen({ userId: author, currentUserId: second }), null);
    assert.equal(f.seen({ userId: account, currentUserId: account }), null);
    f.enable(false);
    assert.equal(f.seen(), null);
});

test("LastSeen rejects mismatched foreground events, permission scopes and hidden messages in the real SQLite query", async t => {
    const f = fixture(t, { enabled: true });
    f.receive({ ...message, channel_id: second });
    f.receive({ ...message, guild_id: second });
    f.receive({ ...message, author: { id: author, bot: true } });
    f.receive(message, false);
    assert.deepEqual(f.queries, []);
    for (const fields of [
        { author: { id: second } }, { type: 20 }, { deleted: true }, { flags: 1 << 6 },
        { redacted: true }, { webhook_id: second }, { author: { id: author, bot: true } }
    ]) {
        f.message(fields);
        f.receive();
        await tick();
        assert.equal(f.seen(), null);
    }
    f.message();
    f.channel({ flags: 1 << 17 });
    f.receive();
    await tick();
    assert.equal(f.seen(), null);
    f.channel({});
    f.owner(second);
    f.receive();
    await tick();
    assert.equal(f.seen(), null);
    assert.equal(f.store.size, 0);
});

test("LastSeen validates a just-cached message before recording it and throttles updates per author", async t => {
    const f = fixture(t, { enabled: true });
    f.wait(ms => {
        assert.equal(ms, 125);
        f.message();
    });
    f.receive();
    await tick();
    const first = f.clock;
    assert.deepEqual(f.store.get(storageKey), [{ user: author, at: first }]);
    assert.equal(f.queries.length, 2);
    f.advance(minute - 1);
    f.receive();
    await tick();
    assert.equal(f.queries.length, 2);
    f.advance(1);
    f.receive();
    await tick();
    assert.deepEqual(f.store.get(storageKey), [{ user: author, at: first + minute }]);
    assert.equal(f.queries.length, 3);
});

test("LastSeen drops reads across a channel change, account change or clearing the history", async t => {
    const f = fixture(t, { enabled: true });
    f.message();
    for (const invalidate of [
        () => f.select({ currentUserId: account, guildId: guild, channelId: second }),
        () => f.account(second),
        () => f.clear()
    ]) {
        const hold = Promise.withResolvers();
        f.afterQuery(() => hold.promise);
        f.receive();
        invalidate();
        hold.resolve();
        await tick();
        assert.equal(f.store.size, 0);
        f.select({ currentUserId: account, guildId: guild, channelId: channel });
        f.account(account);
    }
    f.afterQuery();
    f.receive();
    await tick();
    f.clear();
    assert.equal(f.seen(), null);
    assert.equal(f.store.size, 0);
    f.unload();
    assert.equal(f.removed, 1);
    f.receive();
    await tick();
    assert.equal(f.store.size, 0);
});

test("LastSeen isolates saved data across accounts and expires timestamps after seven days", t => {
    const f = fixture(t, { enabled: true, language: "fr" });
    f.store.set(storageKey, [{ user: author, at: f.clock - 24 * 60 * minute }, { user: second, at: f.clock + 1 }]);
    assert.equal(f.seen(), "Hier à 12:34:56 (message dans un salon consulté)");
    assert.equal(f.seen({ userId: second }), null);
    f.account(second);
    assert.equal(f.seen({ userId: author, currentUserId: second }), null);
    f.account(account);
    f.advance(week);
    assert.equal(f.seen(), null);
});
