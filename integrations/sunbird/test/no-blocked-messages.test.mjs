/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../no-blocked-messages/src/relationships.sql", import.meta.url), "utf8");

test("NoBlockedMessages reads only unique blocked and ignored IDs for the correct foreground owner", t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT, v BLOB); CREATE TABLE relationships(v BLOB)");
    const owner = "200000000000000001";
    const blocked = "200000000000000002";
    const ignored = "200000000000000003";
    const both = "200000000000000004";
    const insert = db.prepare("INSERT INTO relationships VALUES (?)");
    for (const row of [
        { id: owner, type: 2 },
        { id: blocked, type: 2, user: { id: blocked, username: "not projected" } },
        { id: ignored, type: 1, user_ignored: true },
        { id: both, type: 2, user_ignored: true },
        { id: "200000000000000005", type: 1 },
        { id: "200000000000000006", type: 2 },
        { id: "200000000000000006", type: 1 },
        { id: "200000000000000007", type: "2" },
        { id: "200000000000000008", type: 2, user: { id: blocked } }
    ]) insert.run(Buffer.from(JSON.stringify(row)));
    insert.run(Buffer.from("malformed"));
    const read = db.prepare(query);
    const me = db.prepare("INSERT INTO meta VALUES ('me', ?)");
    assert.deepEqual(read.all({ 1: owner }), []);
    me.run(JSON.stringify({ id: owner }));
    assert.deepEqual(read.all({ 1: blocked }), []);
    const rows = read.all({ 1: owner }).map(row => Object.values(row));
    assert.deepEqual(rows[0], [owner, 0]);
    assert.deepEqual(rows.slice(1).sort(), [[blocked, 1], [ignored, 2], [both, 3]]);
    me.run(JSON.stringify({ id: blocked }));
    assert.deepEqual(read.all({ 1: owner }), []);
});
