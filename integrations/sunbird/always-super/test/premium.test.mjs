/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("the verified Nitro account matches exact decimal strings or integers without rounding", t => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB)");
    const save = db.prepare("INSERT OR REPLACE INTO meta VALUES ('me', ?)");
    const query = db.prepare(readFileSync(new URL("../src/premium.sql", import.meta.url), "utf8"));
    query.setReturnArrays(true);
    function lookup(profile, id) {
        save.run(Buffer.from(profile));
        return query.all({ "?1": id });
    }
    for (const id of ["123456789012345678", "18446744073709551615"]) {
        for (const raw of [id, JSON.stringify(id)]) {
            assert.deepEqual(lookup(`{"id":${raw},"premium_type":2}`, id), [[2]]);
            assert.deepEqual(lookup(`{"id":${raw},"premium_type":2}`, String(BigInt(id) - 1n)), []);
        }
    }
    for (const raw of ["null", "true", "1.0", "1e0", '"01"', '" 1"', "[]", "{}"]) {
        assert.deepEqual(lookup(`{"id":${raw},"premium_type":2}`, "1"), []);
    }
    for (const invalid of ["{", '{"id":1}', '{"id":1,"premium_type":true}', '{"id":1,"premium_type":"2"}']) {
        assert.deepEqual(lookup(invalid, "1"), []);
    }
});
