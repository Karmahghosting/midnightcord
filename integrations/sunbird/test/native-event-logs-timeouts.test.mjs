/* SPDX-License-Identifier: GPL-3.0-or-later */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const owner = "100000000000000001";
const channel = "100000000000000002";
const guild = "100000000000000003";
const other = "100000000000000004";
const end = "2026-12-19T15:00:00.123Z";
const key = (a, b) => [a, b].map(id => id.padStart(20, "0")).join(":");
const query = readFileSync(new URL("../message-logger-native/src/scope.sql", import.meta.url), "utf8")
    + readFileSync(new URL("../event-logs/src/timeout-witness.sql", import.meta.url), "utf8");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT, v BLOB); CREATE TABLE channels(k TEXT, v BLOB); CREATE TABLE members(k TEXT, v BLOB)");
    const add = (table, id, fields) => {
        const value = typeof fields === "string" ? fields : JSON.stringify(fields);
        db.prepare("INSERT INTO " + table + " VALUES (?, ?)").run(id, Buffer.from(value));
    };
    const reset = (table, id, fields) => {
        db.prepare("DELETE FROM " + table + " WHERE k=?").run(id);
        if (fields !== undefined) add(table, id, fields);
    };
    const room = fields => reset("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0, ...fields });
    const member = (fields = {}) => reset("members", key(guild, owner), { user_id: owner, ...fields });
    add("meta", "me", { id: owner });
    room();
    member({ communication_disabled_until: end, nick: "never projected", roles: [other] });
    const statement = db.prepare(query);
    const read = ({ asUser = owner, inChannel = channel, inGuild = guild } = {}) =>
        statement.all({ 1: asUser, 2: inChannel, 3: inGuild }).map(row => ({ ...row }));
    return { add, reset, room, member, read };
}

test("own timeout SQL projects only the exact account deadline in the confirmed guild text room", t => {
    const f = fixture(t);
    f.add("members", key(guild, other), { user_id: other, communication_disabled_until: "2026-12-19T16:00:00Z" });
    f.add("members", key(other, owner), { user_id: owner, communication_disabled_until: "2026-12-19T17:00:00Z" });
    assert.deepEqual(f.read(), [{ kind: "text", deadline: end }]);
    assert.deepEqual(f.read({ asUser: other }), []);
    assert.deepEqual(f.read({ inGuild: other }), []);
    assert.deepEqual(f.read({ inChannel: other }), []);
    assert.deepEqual(f.read({ inGuild: "" }), []);
    f.reset("meta", "me", { id: other });
    assert.deepEqual(f.read(), []);
});

test("unknown, duplicate, hidden or inconsistent account, room and member rows cannot witness an absence or deadline", t => {
    const f = fixture(t);
    f.add("meta", "me", { id: owner });
    assert.deepEqual(f.read(), []);
    f.reset("meta", "me", { id: owner });
    f.add("channels", key(other, channel), { id: channel, guild_id: other, type: 0 });
    assert.deepEqual(f.read(), []);
    f.reset("channels", key(other, channel));
    for (const fields of [{ hidden: true }, { nsfw: true }, { type: 2 }, { redacted: true }]) {
        f.room(fields);
        assert.deepEqual(f.read(), []);
    }
    f.room();
    f.add("members", key(guild, owner), { user_id: owner });
    assert.deepEqual(f.read(), []);
    f.reset("members", key(guild, owner));
    assert.deepEqual(f.read(), []);
    for (const fields of [{ user_id: other }, { user: { id: other } }, { guild_id: other }, { deleted: true }, { tombstone: true }]) {
        f.member(fields);
        assert.deepEqual(f.read(), []);
    }
    f.reset("members", key(guild, owner), '{"user_id":"' + owner + '","user":{"id":"' + owner + '","id":"' + other + '"}}');
    assert.deepEqual(f.read(), []);
    f.reset("members", key(guild, owner), '{"user_id":"' + owner + '","communication_disabled_until":null,"communication_disabled_until":"' + end + '"}');
    assert.deepEqual(f.read(), []);
});

test("only an attested member with an unset deadline represents clear; malformed deadlines stay distinguishable", t => {
    const f = fixture(t);
    f.member({ communication_disabled_until: null });
    assert.deepEqual(f.read(), [{ kind: "null", deadline: null }]);
    f.member();
    assert.deepEqual(f.read(), [{ kind: "null", deadline: null }]);
    f.reset("members", key(guild, owner), { user: { id: owner }, guild_id: guild, communication_disabled_until: end });
    assert.deepEqual(f.read(), [{ kind: "text", deadline: end }]);
    for (const [value, kind] of [[37, "integer"], [true, "true"], [{}, "object"], ["x".repeat(36), "text"], ["\0" + end, "text"]]) {
        f.member({ communication_disabled_until: value });
        assert.deepEqual(f.read(), [{ kind, deadline: null }]);
    }
});
