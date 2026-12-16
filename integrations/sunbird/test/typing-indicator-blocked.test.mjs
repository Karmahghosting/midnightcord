/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const query = readFileSync(new URL("../typing-indicator/src/blocked.sql", import.meta.url), "utf8");
const account = "100000000000000001";
const otherAccount = "100000000000000002";
const blocked = "100000000000000003";
const friend = "100000000000000004";
const ignored = "100000000000000005";

function fixture(t) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE relationships(k TEXT PRIMARY KEY, v BLOB);");
    const owner = database.prepare("INSERT OR REPLACE INTO meta VALUES('me', ?)");
    const relationship = database.prepare("INSERT OR REPLACE INTO relationships VALUES(?, ?)");
    return {
        owner(id) { owner.run(JSON.stringify({ id, email: "unprojected@example.invalid" })); },
        relationship(key, data) { relationship.run(key, typeof data === "string" ? data : JSON.stringify(data)); },
        read(expected = account) { return database.prepare(query).all({ "?1": expected }).map(row => [row.kind, row.id]); }
    };
}

test("TypingIndicator reads the sole owner and exact blocked IDs without projecting other relationships", t => {
    const f = fixture(t);
    f.relationship(blocked, { id: blocked, type: 2, user: { id: blocked, username: "private" } });
    f.relationship(friend, { id: friend, type: 1 });
    f.relationship(ignored, { id: ignored, type: 0, user_ignored: true });
    assert.deepEqual(f.read(), []);
    f.owner(otherAccount);
    assert.deepEqual(f.read(), []);
    f.owner(account);
    assert.deepEqual(f.read(), [["owner", account], ["blocked", blocked]]);
});

test("TypingIndicator keeps a malformed or mismatched block distinguishable from a clean snapshot", t => {
    const f = fixture(t);
    f.owner(account);
    f.relationship(blocked, { id: blocked, type: 2, user: { id: otherAccount } });
    f.relationship(friend, "{broken");
    assert.deepEqual(f.read(), [["owner", account], ["invalid", null], ["invalid", null]]);
});

test("TypingIndicator retains an overflow sentinel instead of trusting a truncated block list", t => {
    const f = fixture(t);
    f.owner(account);
    for (let index = 0; index < 1030; index++) {
        const id = String(110000000000000000n + BigInt(index));
        f.relationship(id, { id, type: 2 });
    }
    const rows = f.read();
    assert.equal(rows.length, 1026);
    assert.deepEqual(rows[0], ["owner", account]);
    assert.equal(rows.filter(([kind]) => kind === "blocked").length, 1025);
});
