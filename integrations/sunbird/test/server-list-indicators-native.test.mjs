/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../server-list-indicators/src/count.sql", import.meta.url), "utf8");
const account = "100000000000000001";
const otherAccount = "100000000000000002";
const first = "200000000000000001";
const second = "200000000000000002";
const third = "200000000000000003";
const fourth = "200000000000000004";
const fifth = "200000000000000005";
const padded = id => id.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v BLOB); CREATE TABLE guilds(k TEXT PRIMARY KEY, v BLOB);");
    return {
        account(id) {
            db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run("me", Buffer.from(JSON.stringify({ id })));
        },
        guild(key, fields) {
            db.prepare("INSERT OR REPLACE INTO guilds VALUES (?, ?)").run(key, Buffer.from(fields === null ? "{" : JSON.stringify(fields)));
        },
        count(id, mode = "servers") {
            return db.prepare(query).get({ "?1": id, "?2": mode });
        }
    };
}

test("the native query requires a matching account and distinguishes zero from unavailable", t => {
    const f = fixture(t);
    f.guild(first, { id: first });
    assert.equal(f.count(account), undefined);
    f.account(account);
    assert.equal(f.count(otherAccount), undefined);
    assert.deepEqual({ ...f.count(account, "friends") }, { account_id: account, guild_count: null });
    f.guild(first, { id: first, deleted: true });
    assert.deepEqual({ ...f.count(account) }, { account_id: account, guild_count: 0 });
    f.account(otherAccount);
    assert.equal(f.count(account), undefined);
});

test("canonical keys are counted once and current removals or malformed cache rows do not resurrect a guild", t => {
    const f = fixture(t);
    f.account(account);
    f.guild(first, { id: first });
    f.guild(padded(first), { properties: { id: first } });
    f.guild(second, { id: second });
    f.guild(padded(second), { properties: { id: second, deleted: true } });
    f.guild(third, { id: third });
    f.guild(padded(third), null);
    f.guild(fourth, { id: fourth, unavailable: true });
    f.guild(fifth, { id: first });
    f.guild("0" + fourth, { id: fourth });
    assert.deepEqual({ ...f.count(account) }, { account_id: account, guild_count: 2 });
});
