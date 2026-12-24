/* SPDX-License-Identifier: GPL-3.0-or-later */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { logCacheKey } from "../message-log-cache-scope.mts";
import { registerOnePingPerDm } from "../one-ping-per-dm.mts";
import { registerPrivateNotifications } from "../private-notifications.mts";

const owner = "100000000000000001", author = "100000000000000002", channel = "300000000000000001";
const first = "400000000000000001", second = "400000000000000002", third = "400000000000000003";
const scope = { accountId: owner, channelId: channel, guildId: null };
function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["channels", "meta", "messages", "read_states"]) db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v TEXT)");
    function put(table, k, row) { db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?,?)").run(k, JSON.stringify(row)); }
    const setKind = type => put("channels", logCacheKey("0", channel), { id: channel, type });
    const ack = id => put("read_states", channel.padStart(20, "0"), { ack_message_id: id });
    const message = (id, fields = {}) => put("messages", logCacheKey(channel, id), { id, channel_id: channel, author: { id: author }, ...fields });
    setKind(1);
    put("meta", "me", { id: owner });
    for (const id of [first, second, third]) message(id);
    let account = owner, switched, unload, prefs;
    const host = {
        ui: { currentPlace: () => ({ currentUserId: account }) },
        stores: { sql: async (query, ...values) => db.prepare(query).all(Object.fromEntries(values.map((value, i) => ["?" + (i + 1), value]))) },
        settings: { define(schema) { return prefs = Object.fromEntries(Object.entries(schema).map(([field, s]) => [field, s.default])); } },
        onAccountSwitch(fn) { switched = fn; }, onUnload(fn) { unload = fn; }
    };
    const { native, suppress } = registerOnePingPerDm(host, { enabled: true });
    return { ack, message, setKind, prefs, host, put, native, run: (id, place = scope) => suppress(place, id, author),
        switchAccount(id) { account = id; switched(id); }, stop() { unload(); } };
}

test("the first cached unread DM alerts and an acknowledgement opens the next batch", async t => {
    const f = fixture(t);
    assert.equal(await f.run(second), false);
    f.ack("0");
    assert.equal(await f.run(first), false);
    assert.equal(await f.run(second), true);
    f.ack(second);
    assert.equal(await f.run(third), false);
    assert.equal(await f.run(second), true);
    f.ack("bad-id");
    assert.equal(await f.run(second), false);
});

test("DM kind, direct mentions, group-wide mentions and user exceptions match Classic", async t => {
    const f = fixture(t);
    f.ack("0");
    f.prefs.onePingPerDmMode = "group_dm";
    assert.equal(await f.run(second), false);
    f.setKind(3);
    assert.equal(await f.run(second), true);
    f.message(second, { mentions: [{ id: owner }] });
    f.prefs.onePingPerDmMentions = true;
    assert.equal(await f.run(second), false);
    f.message(second, { mention_everyone: true });
    f.prefs.onePingPerDmEveryone = true;
    assert.equal(await f.run(second), false);
    f.prefs.onePingPerDmIgnoreUsers = author;
    f.message(second);
    assert.equal(await f.run(second), false);
    f.prefs.onePingPerDmIgnoreUsers = "";
    f.prefs.onePingPerDmMode = "user_dm";
    assert.equal(await f.run(second), false);
    f.setKind(1);
    assert.equal(await f.run(second), true);
});

test("account, message and channel identity must still match when a lookup completes", async t => {
    const f = fixture(t);
    f.ack("0");
    assert.equal(await f.run(second, { ...scope, guildId: author }), false);
    f.message(second, { author: { id: owner } });
    assert.equal(await f.run(second), false);
    f.message(second);
    const pending = f.run(second);
    f.switchAccount(author);
    f.switchAccount(owner);
    assert.equal(await pending, false);
    f.put("meta", "me", { id: author });
    assert.equal(await f.run(second), false);
    f.stop();
    assert.equal(await f.run(second), false);
});

test("an unavailable foreground view leaves the original alert alone", async t => {
    const f = fixture(t);
    f.ack("0");
    f.host.ui.currentPlace = () => { throw new Error("view closed"); };
    assert.equal(await f.run(second), false);
});

test("native silence is decided before Discord handles the DM, preserving exclusions and the first alert", t => {
    const f = fixture(t);
    let hooks, reads = 0;
    const state = { accountId: owner, kind: 1, hasUnread: false };
    registerPrivateNotifications({
        gateway: { messageCreate: "incoming" },
        hook(signal, handlers) { assert.equal(signal, "incoming"); hooks = handlers; },
        stores: { privateMessageState(ch, id) {
            reads++;
            assert.equal(ch, channel);
            assert.equal(id, second);
            return state;
        } }
    }, f.native);
    const incoming = extras => hooks.suppressNotification({ id: second, author: { id: author }, channel_id: channel, ...extras });
    assert.equal(incoming({ guild_id: channel }), false);
    assert.equal(incoming({ flags: 4096 }), false);
    assert.equal(reads, 0);
    assert.equal(incoming(), false);
    state.hasUnread = true;
    assert.equal(incoming(), true);
    assert.equal(incoming({ author: { id: owner } }), false);
    f.prefs.onePingPerDmMentions = true;
    assert.equal(incoming({ mentions: [{ id: owner }] }), false);
    f.prefs.onePingPerDmMode = "group_dm";
    assert.equal(incoming(), false);
    state.kind = 3;
    assert.equal(incoming(), true);
    f.prefs.onePingPerDmEveryone = true;
    assert.equal(incoming({ mention_everyone: true }), false);
    f.prefs.onePingPerDmIgnoreUsers = author;
    assert.equal(incoming(), false);
    f.prefs.onePingPerDmIgnoreUsers = "";
    state.hasUnread = null;
    assert.equal(incoming(), false);
    state.hasUnread = true;
    f.stop();
    const previous = reads;
    assert.equal(incoming(), false);
    assert.equal(reads, previous);
});
