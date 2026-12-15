/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const query = readFileSync(new URL("../rendered-message-scope.sql", import.meta.url), "utf8")
    + readFileSync(new URL("../custom-user-colors/src/cache.sql", import.meta.url), "utf8");
const account = "123456789012345678";
const otherAccount = "223456789012345678";
const channel = "323456789012345678";
const guild = "423456789012345678";
const author = "523456789012345678";
const messageId = "623456789012345678";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v TEXT)");
    function put(table, k, row) { db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(k, JSON.stringify(row)); }
    put("meta", "me", { id: account });
    const sql = db.prepare(query);
    sql.setReturnArrays(true);
    function draw({ owner = account, here = channel, at = guild } = {}) {
        return sql.all({ "?1": owner, "?2": here, "?3": at, "?4": JSON.stringify([messageId]) });
    }
    function line(fields = {}) {
        put("messages", key(channel, messageId), {
            id: messageId, channel_id: channel, guild_id: guild, type: 0, author: { id: author },
            content: "This column is never projected", ...fields
        });
    }
    return { put, draw, line };
}

test("the WASM tint reads only exact rendered message authors, with server status resolved from SQLite", t => {
    const { put, draw, line } = fixture(t);
    put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0 });
    line();
    assert.deepEqual(draw(), [[messageId, author, 1]]);
    assert.deepEqual(draw({ at: "" }), [[messageId, author, 1]]);
    assert.deepEqual(draw({ at: otherAccount }), []);
    assert.deepEqual(draw({ owner: otherAccount }), []);
    assert.deepEqual(draw({ here: otherAccount }), []);
    for (const fields of [
        { id: otherAccount }, { channel_id: otherAccount }, { guild_id: otherAccount }, { author: { id: 1 } },
        { type: 6 }, { deleted: true }, { deleted_at: "x" }, { hidden: true }, { redacted: true },
        { flags: 64 }, { flags: -1 }, { flags: "0" }, { ephemeral: true }, { state: "SEND_FAILED" }
    ]) {
        line(fields);
        assert.deepEqual(draw(), []);
    }
});

test("supports both private channel types and refuses hidden or ambiguous channel cache keys", t => {
    const { put, draw, line } = fixture(t);
    line({ guild_id: null });
    for (const type of [1, 3]) {
        put("channels", key("0", channel), { id: channel, type });
        assert.deepEqual(draw({ at: "" }), [[messageId, author, 0]]);
        assert.deepEqual(draw(), []);
    }
    put("channels", key("0", channel), { id: channel, type: 1, hidden: true });
    assert.deepEqual(draw({ at: "" }), []);
    put("channels", key("0", channel), { id: channel, type: 1 });
    put("channels", key(guild, channel), { id: channel, type: 0 });
    assert.deepEqual(draw({ at: "" }), []);
});
