/* SPDX-License-Identifier: GPL-3.0-or-later */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const owner = "100000000000000001";
const other = "100000000000000002";
const query = readFileSync(new URL("../event-logs/src/timeline-owner.sql", import.meta.url), "utf8");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT, v BLOB)");
    const add = (value, key = "me") => db.prepare("INSERT INTO meta VALUES (?, ?)").run(key, Buffer.from(value));
    const clear = () => db.exec("DELETE FROM meta");
    const read = account => db.prepare(query).all({ 1: account }).map(row => Object.values(row));
    return { add, clear, read };
}

test("the native timeline independently attests the account of the live journals", t => {
    const f = fixture(t);
    f.add(JSON.stringify({ id: owner, username: "never projected", token: "never projected" }));
    f.add(JSON.stringify({ id: other }), "different-key");
    assert.deepEqual(f.read(owner), [[1]]);
    assert.deepEqual(f.read(other), []);
    f.clear();
    f.add(JSON.stringify({ id: other }));
    assert.deepEqual(f.read(owner), []);
    assert.deepEqual(f.read(other), [[1]]);
});

test("the native timeline rejects ambiguous, malformed, oversized and noncanonical identity records", t => {
    const f = fixture(t);
    assert.deepEqual(f.read(owner), []);
    f.add(JSON.stringify({ id: owner }));
    f.add(JSON.stringify({ id: other }));
    assert.deepEqual(f.read(owner), []);
    for (const document of [
        "invalid JSON", "null", "[]",
        '{"id":"' + owner + '","id":"' + other + '"}',
        JSON.stringify({ id: Number(owner) }),
        JSON.stringify({ id: owner, oversized: "x".repeat(65_536) }),
    ]) {
        f.clear();
        f.add(document);
        assert.deepEqual(f.read(owner), []);
    }
    for (const id of ["0" + owner, owner + "\0", "18446744073709551616", "x".repeat(18)]) {
        f.clear();
        f.add(JSON.stringify({ id }));
        assert.deepEqual(f.read(id), []);
    }
});
