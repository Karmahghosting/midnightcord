/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const read = file => readFileSync(new URL(file, import.meta.url), "utf8");
const activeSql = "WITH active AS (" + read("../typing-indicator/src/foreground.sql") + read("../event-logs/src/verify-active.sql");
const mentionSql = read("../event-logs/src/mention.sql");
const [owner, active, picked, guild, author, alternate] = Array.from({ length: 6 }, (_, index) => "10000000000000000" + (index + 1));
const editTime = "2026-12-13T21:15:40.794851+00:00";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE messages(k TEXT PRIMARY KEY, v TEXT);");
    database.prepare("INSERT INTO meta(k, v) VALUES ('me', ?)").run(JSON.stringify({ id: owner }));
    const writeChannel = database.prepare("INSERT OR REPLACE INTO channels(k, v) VALUES (?, ?)");
    const writeMessage = database.prepare("INSERT OR REPLACE INTO messages(k, v) VALUES (?, ?)");
    const activeQuery = database.prepare(activeSql);
    const mentionQuery = database.prepare(mentionSql);
    const encode = value => typeof value === "string" ? value : JSON.stringify(value);
    writeChannel.run(key(guild, active), encode({ id: active, type: 0 }));
    return {
        channel(value, server = guild, channel = active) { writeChannel.run(key(server, channel), encode(value)); },
        message(fields = {}) {
            writeMessage.run(key(active, picked), encode({
                id: picked, channel_id: active, guild_id: guild, type: 0, author: { id: author },
                mentions: [{ id: owner }], ...fields
            }));
        },
        scope(account = owner, channel = active) { return activeQuery.all({ 1: account, 2: channel }).map(row => row.guild); },
        witness({ account = owner, from = author, edit = "" } = {}) {
            return mentionQuery.all({
                1: account, 2: key(guild, active), 3: active, 4: guild,
                5: key(active, picked), 6: picked, 7: from, 8: edit
            }).map(row => [row.state, row.author]);
        }
    };
}

test("stock foreground lookup accepts one text channel in the owner's cache", t => {
    const f = fixture(t);
    assert.deepEqual(f.scope(), [guild]);
    assert.deepEqual(f.scope(alternate), []);
    assert.deepEqual(f.scope(owner, alternate), []);
    f.channel({ id: active, type: 0, nsfw: true });
    assert.deepEqual(f.scope(), [null]);
    f.channel({ id: active, type: 0, hidden: true });
    assert.deepEqual(f.scope(), [null]);
    f.channel({ id: active, type: 2 });
    assert.deepEqual(f.scope(), [null]);
    f.channel({ id: active, type: 0 });
    f.channel({ id: active, type: 0 }, alternate);
    assert.equal(f.scope().length, 2);
});

test("only the exact cached mention supplies an author and edit witness", t => {
    const f = fixture(t);
    assert.deepEqual(f.witness(), [["absent", null]]);
    f.message({ content: "une donnée qui ne doit pas être retournée" });
    assert.deepEqual(f.witness(), [["verified", author]]);
    assert.deepEqual(f.witness({ account: alternate }), []);
    assert.deepEqual(f.witness({ from: alternate }), [["invalid", null]]);
    assert.deepEqual(f.witness({ edit: editTime }), [["unpublished", null]]);
    f.message({ edited_timestamp: editTime });
    assert.deepEqual(f.witness({ edit: editTime, from: "" }), [["verified", author]]);
    f.message({ mentions: ["{malformé", { id: alternate }] });
    assert.deepEqual(f.witness(), [["invalid", null]]);
});

test("identity, mention bounds and hidden record checks fail closed", t => {
    const f = fixture(t);
    for (const fields of [
        { channel_id: alternate }, { guild_id: alternate }, { id: alternate },
        { author: { id: owner } }, { type: 3 }, { deleted: true }, { deleted_at: editTime }, { redacted: true },
        { flags: 1 << 6 }, { flags: 1 << 7 }, { flags: 1 << 14 }, { flags: 1 << 15 },
        { mentions: [] }, { mentions: Array(101).fill({ id: owner }) },
        { content: "x".repeat(262144) },
    ]) {
        f.message(fields);
        assert.equal(f.witness()[0][0], "invalid");
    }
    f.message();
    f.channel({ id: active, type: 0, deleted: true });
    assert.deepEqual(f.witness(), []);
});
