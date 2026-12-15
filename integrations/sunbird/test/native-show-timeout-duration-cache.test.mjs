/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const query = readFileSync(new URL("../rendered-message-scope.sql", import.meta.url), "utf8")
    + readFileSync(new URL("../show-timeout-duration/src/timeout.sql", import.meta.url), "utf8");
const account = "123456789012345678";
const channel = "223456789012345678";
const guild = "323456789012345678";
const author = "423456789012345678";
const id = "523456789012345678";
const other = "623456789012345678";
const expires = "2026-12-20T12:00:00.123456789+00:00";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages", "members"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB)");
    }
    function put(table, k, row) {
        db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(k, Buffer.from(JSON.stringify(row)));
    }
    function room(fields = {}) {
        put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0, ...fields });
    }
    function message(fields = {}) {
        put("messages", key(channel, id), {
            id, channel_id: channel, guild_id: guild, type: 0, author: { id: author },
            member: { communication_disabled_until: expires },
            content: "The query must never project this text",
            ...fields
        });
    }
    function member(fields = {}) {
        put("members", key(guild, author), {
            guild_id: guild, user: { id: author }, communication_disabled_until: expires, ...fields
        });
    }
    put("meta", "me", { id: account });
    room();
    message();
    const statement = db.prepare(query);
    statement.setReturnArrays(true);
    function draw({ owner = account, at = guild, here = channel } = {}) {
        return statement.all({ "?1": owner, "?2": here, "?3": at, "?4": JSON.stringify([id]) });
    }
    return { put, room, message, member, draw };
}

test("uses the current guild member row and never revives a stale message timeout", t => {
    const { draw, member, put } = fixture(t);
    const noDeadline = [[id, guild, author, ""]];
    assert.deepEqual(draw(), noDeadline);
    put("members", key(other, author), { guild_id: other, user: { id: author }, communication_disabled_until: expires });
    assert.deepEqual(draw(), noDeadline);
    member();
    assert.deepEqual(draw(), [[id, guild, author, expires]]);
    assert.deepEqual(draw({ at: "" }), [[id, guild, author, expires]]);
    for (const fields of [
        { guild_id: other },
        { user: { id: other } },
        { user_id: other },
        { communication_disabled_until: null },
        { communication_disabled_until: Date.parse(expires) }
    ]) {
        member(fields);
        assert.deepEqual(draw(), noDeadline);
    }
});

test("rejects account mismatches, private channels and unavailable messages", t => {
    const { draw, room, message, member, put } = fixture(t);
    member();
    assert.deepEqual(draw({ owner: other }), []);
    assert.deepEqual(draw({ here: other }), []);
    assert.deepEqual(draw({ at: other }), []);
    for (const fields of [
        { id: other }, { channel_id: other }, { guild_id: other },
        { author: { id: author, bot: true } }, { author: { id: author, system: true } },
        { author: { id: 423456789012345678n.toString().padStart(20, "0") } },
        { hidden: true }, { deleted: true }, { redacted: true }, { ephemeral: true }, { flags: 64 },
        { state: "SEND_FAILED" }, { webhook_id: other }
    ]) {
        message(fields);
        assert.deepEqual(draw(), []);
    }
    message();
    room({ nsfw: true });
    assert.deepEqual(draw(), []);
    room();
    put("channels", key("0", channel), { id: channel, type: 1 });
    assert.deepEqual(draw({ at: "" }), []);
});
