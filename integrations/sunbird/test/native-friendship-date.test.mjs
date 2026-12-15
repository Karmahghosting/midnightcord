/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../friendship-ranks/src/friend-date.sql", import.meta.url), "utf8");
const account = "123456789012345679";
const friend = "223456789012345679";
const other = "323456789012345679";
const since = "2020-02-29T23:59:59-05:00";
const padded = friend.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB NOT NULL); CREATE TABLE relationships (k TEXT PRIMARY KEY, v BLOB NOT NULL);");
    const save = db.prepare("INSERT OR REPLACE INTO relationships VALUES (?, ?)");
    const metadata = db.prepare("INSERT OR REPLACE INTO meta VALUES ('me', ?)");
    const write = (key, value) => save.run(key, Buffer.from(JSON.stringify(value)));
    const writeOwner = id => metadata.run(Buffer.from(JSON.stringify({ id })));
    writeOwner(account);
    const valid = { id: friend, type: 1, since, user: { id: friend, avatar: "private-profile-field" } };
    const statement = db.prepare(query);
    statement.setReturnArrays(true);
    function inspect(owner = account, target = friend) {
        return statement.all({ "?1": owner, "?2": target });
    }
    return { db, inspect, valid, write, writeOwner };
}

test("native friendship menus read only the timestamp of the selected friend", t => {
    const { db, inspect, valid, write, writeOwner } = fixture(t);
    write(padded, valid);
    assert.deepEqual(inspect(), [[since]]);
    assert.deepEqual(inspect(other), []);
    assert.deepEqual(inspect(account, other), []);
    writeOwner(other);
    assert.deepEqual(inspect(), []);
    writeOwner(account);
    write(friend, valid);
    assert.deepEqual(inspect(), []);
    db.prepare("DELETE FROM relationships WHERE k = ?").run(padded);
    assert.deepEqual(inspect(), [[since]]);
    write(friend, { ...valid, user: undefined });
    assert.deepEqual(inspect(), [[since]]);
});

test("native friendship menus reject tombstones, mismatched identities and malformed dates", t => {
    const { db, inspect, valid, write } = fixture(t);
    for (const patch of [
        { id: other }, { user: { id: other } }, { type: 2 }, { type: "1" },
        { deleted: true }, { deleted_at: since }, { redacted: true },
        { since: 42 }, { since: "a".repeat(33) }, { unnecessary: "a".repeat(8192) }
    ]) {
        write(padded, { ...valid, ...patch });
        assert.deepEqual(inspect(), []);
    }
    db.prepare("UPDATE relationships SET v = ? WHERE k = ?").run(Buffer.from("{"), padded);
    assert.deepEqual(inspect(), []);
});
