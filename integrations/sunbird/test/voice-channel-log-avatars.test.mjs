/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../voice-channel-log/src/avatars.sql", import.meta.url), "utf8");
const account = "123456789012345679";
const peer = "223456789012345679";
const second = "323456789012345679";
const guild = "423456789012345679";
const avatar = "0123456789abcdef0123456789abcdef";
const guildAvatar = "a_0123456789abcdef0123456789abcdef";
const key = id => id.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec(`
        CREATE TABLE meta (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;
        CREATE TABLE members (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;
        CREATE TABLE users (k TEXT PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID;
    `);
    const put = (table, id, fields) => {
        const blob = Buffer.isBuffer(fields) ? fields : Buffer.from(JSON.stringify(fields));
        db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?)`).run(id, blob);
    };
    put("meta", "me", { id: account });
    const read = db.prepare(query);
    read.setReturnArrays(true);
    return {
        current(value) { put("meta", "me", value); },
        user(id, value) { put("users", key(id), value); },
        member(id, value) { put("members", `${key(guild)}:${key(id)}`, value); },
        avatars(ids, user = account, server = guild) {
            return read.all({ "?1": user, "?2": server, "?3": ids[0] ?? "", "?4": ids[1] ?? "", "?5": ids[2] ?? "" });
        }
    };
}

test("projects only cached avatars for distinct visible IDs in the active account and exact guild", t => {
    const db = fixture(t);
    db.user(peer, { id: peer, avatar, username: "not projected" });
    db.user(second, { id: second, avatar });
    db.member(peer, { user: { id: peer }, guild_id: guild, avatar: guildAvatar, nick: "not projected" });
    assert.deepEqual(db.avatars([peer, peer]), [[peer, guildAvatar, avatar]]);
    assert.deepEqual(db.avatars([peer], account, ""), [[peer, null, avatar]]);
    assert.deepEqual(db.avatars([peer], account, second), [[peer, null, avatar]]);
    assert.deepEqual(db.avatars([]), []);
    assert.deepEqual(db.avatars([peer], second), []);
    db.current(Buffer.from("malformed"));
    assert.deepEqual(db.avatars([peer]), []);
});

test("does not return avatars from conflicting, unavailable or oversized cache entries", t => {
    const db = fixture(t);
    db.user(peer, { id: peer, avatar });
    for (const fields of [
        { user_id: second },
        { user: { id: second } },
        { guild_id: second },
        { redacted: true },
        { unavailable: true },
        { deleted_at: "2025-01-01" }
    ]) {
        db.member(peer, { user_id: peer, guild_id: guild, avatar: guildAvatar, ...fields });
        assert.deepEqual(db.avatars([peer]), [[peer, null, avatar]]);
    }

    db.member(peer, Buffer.from("{bad"));
    db.user(peer, { id: second, avatar });
    assert.deepEqual(db.avatars([peer]), [[peer, null, null]]);
    db.user(peer, { id: peer, avatar, notes: "x".repeat(20_000) });
    assert.deepEqual(db.avatars([peer]), [[peer, null, null]]);
    db.user(peer, { id: peer, avatar: { url: "not an avatar hash" } });
    assert.deepEqual(db.avatars([peer]), [[peer, null, null]]);
});
