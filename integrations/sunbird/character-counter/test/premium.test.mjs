/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const query = readFileSync(new URL("../src/premium.sql", import.meta.url), "utf8");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB)");
    const put = db.prepare("INSERT OR REPLACE INTO meta VALUES ('me', ?)");
    const premium = db.prepare(query);
    premium.setReturnArrays(true);
    return (account, profile) => {
        put.run(Buffer.from(profile));
        return premium.all({ "?1": account });
    };
}

test("the fallback dialog matches exact decimal text and integer IDs without rounding", t => {
    const lookup = fixture(t);
    for (const id of ["123456789012345678", "18446744073709551615"]) {
        for (const value of [id, JSON.stringify(id)]) {
            const profile = `{"id":${value},"premium_type":2}`;
            assert.deepEqual(lookup(id, profile), [[2]]);
            assert.deepEqual(lookup(String(BigInt(id) - 1n), profile), []);
        }
    }
});

test("a malformed profile, coerced ID or non-integer tier cannot grant the higher limit", t => {
    const lookup = fixture(t);
    for (const id of ["true", "1.0", "1e0", "null", "[1]", '"01"', '"1 "', '"1\\u0000"']) {
        assert.deepEqual(lookup("1", `{"id":${id},"premium_type":2}`), []);
    }
    for (const tier of ["true", "2.0", "null", '"2"']) {
        assert.deepEqual(lookup("1", `{"id":"1","premium_type":${tier}}`), []);
    }
    assert.deepEqual(lookup("1", "{"), []);
    assert.deepEqual(lookup("1", JSON.stringify({ id: 1, premium_type: 2, pad: "x".repeat(65536) })), []);
});
