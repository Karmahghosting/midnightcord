/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../event-logs/src/relations.sql", import.meta.url), "utf8");
const owner = "123456789012345679";
const friend = "223456789012345679";
const other = "323456789012345679";
const padded = friend.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v BLOB NOT NULL); CREATE TABLE relationships (k TEXT PRIMARY KEY, v BLOB NOT NULL);");
    const save = db.prepare("INSERT OR REPLACE INTO relationships VALUES (?, ?)");
    const metadata = db.prepare("INSERT OR REPLACE INTO meta VALUES ('me', ?)");
    metadata.run(Buffer.from(JSON.stringify({ id: owner })));
    const write = (key, value) => save.run(key, Buffer.from(JSON.stringify(value)));
    const statement = db.prepare(query);
    statement.setReturnArrays(true);
    function inspect(target = "", account = owner) {
        return statement.all({ "?1": account, "?2": target });
    }
    const valid = { id: friend, type: 1, user: { id: friend, username: "Alice", avatar: "unused" } };
    return { db, inspect, valid, write };
}

test("the native relationships journal projects only verified identities from the selected account", t => {
    const { inspect, valid, write } = fixture(t);
    write(padded, valid);
    write(other, { id: other, type: 2 });
    assert.deepEqual(inspect(friend), [[owner, 1, null, null, null], [null, null, friend, 1, "Alice"]]);
    assert.deepEqual(inspect(other), [[owner, 1, null, null, null], [null, null, other, 2, null]]);
    assert.deepEqual(inspect(friend, other), []);
    const baseline = inspect();
    assert.deepEqual(baseline[0], [owner, 2, null, null, null]);
    assert.equal(baseline.length, 3);
});

test("absence is distinct from a redacted, invalid, missing, or conflicting relationship document", t => {
    const { db, inspect, valid, write } = fixture(t);
    assert.deepEqual(inspect(friend), [[owner, 0, null, null, null]]);
    for (const patch of [
        { id: other }, { type: "1" }, { type: 5 }, { user: { id: other, username: "Wrong" } },
        { redacted: true }, { deleted: true }, { deleted_at: "2026-04-04T10:00:00Z" }
    ]) {
        write(padded, { ...valid, ...patch });
        assert.deepEqual(inspect(friend), [[owner, 1, null, null, null]]);
    }
    db.prepare("UPDATE relationships SET v = ? WHERE k = ?").run(Buffer.from("{"), padded);
    assert.deepEqual(inspect(friend), [[owner, 1, null, null, null]]);
    write(friend, valid);
    assert.deepEqual(inspect(friend), [[owner, 2, null, null, null]]);
});
