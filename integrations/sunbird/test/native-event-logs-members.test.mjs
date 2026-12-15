/* SPDX-License-Identifier: GPL-3.0-or-later */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const owner = "100000000000000001";
const channel = "100000000000000002";
const guild = "100000000000000003";
const subject = "100000000000000004";
const other = "100000000000000005";
const joinedAt = "2026-12-19T15:00:00.123Z";
const key = (a, b) => [a, b].map(id => id.padStart(20, "0")).join(":");
const load = path => readFileSync(new URL(path, import.meta.url), "utf8");
const query = load("../message-logger-native/src/scope.sql") + load("../event-logs/src/member-witness.sql");
const absent = [{ state: "absent", joined_at: null }];
const present = [{ state: "present", joined_at: joinedAt }];
const invalid = [{ state: "invalid", joined_at: null }];

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT, v BLOB); CREATE TABLE channels(k TEXT, v BLOB); CREATE TABLE members(k TEXT, v BLOB)");
    function add(table, id, fields) {
        const value = typeof fields === "string" ? fields : JSON.stringify(fields);
        db.prepare("INSERT INTO " + table + " VALUES (?, ?)").run(id, Buffer.from(value));
    }
    function reset(table, id, fields) {
        db.prepare("DELETE FROM " + table + " WHERE k=?").run(id);
        if (fields !== undefined) add(table, id, fields);
    }
    const room = fields => reset("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0, ...fields });
    const member = (fields = {}) => reset("members", key(guild, subject), { user_id: subject, joined_at: joinedAt, ...fields });
    const clearMember = () => reset("members", key(guild, subject));
    add("meta", "me", { id: owner });
    room();
    const statement = db.prepare(query);
    const read = ({ asUser = owner, inChannel = channel, inGuild = guild, target = subject } = {}) =>
        statement.all({ 1: asUser, 2: inChannel, 3: inGuild, 4: target }).map(row => ({ ...row }));
    return { add, reset, room, member, clearMember, read };
}

test("the verified guild text room distinguishes an exact join from an exact absent member", t => {
    const f = fixture(t);
    f.add("members", key(other, subject), { user_id: subject, joined_at: joinedAt });
    f.add("members", key(guild, owner), { user_id: owner, joined_at: joinedAt });
    f.add("members", key(guild, other), { user_id: other, joined_at: joinedAt });
    assert.deepEqual(f.read(), absent);
    f.member({ guild_id: guild, user: { id: subject }, roles: [other], nick: "never projected" });
    assert.deepEqual(f.read(), present);
    f.reset("members", key(guild, subject), { guild_id: guild, user: { id: subject }, joined_at: joinedAt });
    assert.deepEqual(f.read(), present);
    f.reset("members", key(guild, subject), { user_id: subject, roles: [other], nick: "never projected" });
    assert.deepEqual(f.read(), [{ state: "present", joined_at: null }]);
    f.clearMember();
    assert.deepEqual(f.read(), absent);
    assert.deepEqual(f.read({ target: owner }), []);
});

test("unverified account, room, and malformed subject IDs never certify a departure", t => {
    const f = fixture(t);
    assert.deepEqual(f.read({ asUser: other }), []);
    assert.deepEqual(f.read({ inChannel: other }), []);
    assert.deepEqual(f.read({ inGuild: other }), []);
    assert.deepEqual(f.read({ inGuild: "" }), []);
    for (const target of [0, "0", "0" + subject, subject + " ", subject + "\0", "18446744073709551616"]) {
        assert.deepEqual(f.read({ target }), []);
    }
    f.add("meta", "me", { id: owner });
    assert.deepEqual(f.read(), []);
    f.reset("meta", "me", { id: owner });
    f.add("channels", key(other, channel), { id: channel, guild_id: other, type: 0 });
    assert.deepEqual(f.read(), []);
    f.reset("channels", key(other, channel));
    for (const fields of [{ hidden: true }, { nsfw: true }, { redacted: true }, { type: 2 }, { guild_id: other }]) {
        f.room(fields);
        assert.deepEqual(f.read(), []);
    }
});

test("duplicate, invalid, inconsistent or hidden member cache entries are never mistaken for absence", t => {
    const f = fixture(t);
    f.member();
    f.add("members", key(guild, subject), { user_id: subject, joined_at: joinedAt });
    assert.deepEqual(f.read(), invalid);
    for (const fields of [
        { user_id: other }, { user_id: Number(subject) }, { guild_id: other }, { user: { id: other } },
        { deleted: true }, { deleted_at: joinedAt }, { tombstone: true }, { tombstoned: true },
        { hidden: true }, { redacted: true }, { unavailable: true },
        { joined_at: null }, { joined_at: 4 }, { joined_at: "x".repeat(36) },
        { joined_at: "\0" + joinedAt }, { secret: "x".repeat(262145) },
    ]) {
        f.member(fields);
        assert.deepEqual(f.read(), invalid);
    }
    for (const value of [
        "invalid JSON", "null", "[]",
        '{"user_id":"' + subject + '","user_id":"' + other + '","joined_at":"' + joinedAt + '"}',
        '{"user":{"id":"' + subject + '","id":"' + other + '"},"joined_at":"' + joinedAt + '"}',
        '{"user_id":"' + subject + '","joined_at":"' + joinedAt + '","joined_at":"' + joinedAt + '"}',
    ]) {
        f.reset("members", key(guild, subject), value);
        assert.deepEqual(f.read(), invalid);
    }
});
