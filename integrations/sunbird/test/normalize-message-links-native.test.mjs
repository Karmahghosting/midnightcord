/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../rendered-message-scope.sql", import.meta.url), "utf8")
    + readFileSync(new URL("../normalize-message-links/src/cache.sql", import.meta.url), "utf8");
const account = "100000000000000001";
const channel = "100000000000000002";
const message = "100000000000000003";
const guild = "100000000000000004";
const other = "100000000000000005";
const cacheKey = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k, v); CREATE TABLE channels(k, v); CREATE TABLE messages(k, v);");
    const write = (table, key, value) => {
        database.prepare("INSERT INTO " + table + " VALUES (?, ?)").run(key, JSON.stringify(value));
    };
    const copyLocation = (as = account) => database.prepare(query).all({
        1: as, 2: channel, 3: "", 4: JSON.stringify([message])
    }).map(row => row.guild);
    write("meta", "me", { id: account });
    return {
        copyLocation,
        addChannel: (id, fields) => write("channels", cacheKey(id, channel), { id: channel, ...fields }),
        addMessage: fields => write("messages", cacheKey(channel, message), { id: message, channel_id: channel, ...fields }),
    };
}

test("the selected owner and exact visible message can prove a missing guild ID", t => {
    const f = fixture(t);
    f.addChannel(guild, { type: 0 });
    assert.deepEqual(f.copyLocation(), []);
    f.addMessage({ guild_id: guild });
    assert.deepEqual(f.copyLocation(), [guild]);
    assert.deepEqual(f.copyLocation(other), []);
});

for (const kind of [1, 3]) {
    test(`a witnessed private conversation of type ${kind} yields the private link location`, t => {
        const f = fixture(t);
        f.addChannel("", { type: kind });
        f.addMessage({});
        assert.deepEqual(f.copyLocation(), [""]);
    });
}

test("ambiguous channel keys and nonvisible message rows are rejected", t => {
    const f = fixture(t);
    f.addChannel(guild, { type: 0 });
    f.addMessage({ deleted: true });
    assert.deepEqual(f.copyLocation(), []);
    f.addMessage({ guild_id: other });
    assert.deepEqual(f.copyLocation(), []);
    f.addMessage({ channel_id: other });
    assert.deepEqual(f.copyLocation(), []);
    f.addChannel("", { type: 1 });
    f.addMessage({});
    assert.deepEqual(f.copyLocation(), []);
});
