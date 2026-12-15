/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const query = readFileSync(new URL("../rendered-message-scope.sql", import.meta.url), "utf8")
    + readFileSync(new URL("../force-owner-crown/src/cache.sql", import.meta.url), "utf8");
const account = "123456789012345678";
const channel = "223456789012345678";
const guild = "323456789012345678";
const owner = "423456789012345678";
const id = "523456789012345678";
const other = "623456789012345678";
const padded = id => id.padStart(20, "0");
const key = (left, right) => padded(left) + ":" + padded(right);

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages", "guilds"]) {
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
            id, channel_id: channel, guild_id: guild, type: 0, author: { id: owner },
            content: "The query projects only the selected message ID",
            ...fields
        });
    }
    put("meta", "me", { id: account });
    room();
    message();
    const statement = db.prepare(query);
    statement.setReturnArrays(true);
    function draw({ viewer = account, at = guild, here = channel } = {}) {
        return statement.all({ "?1": viewer, "?2": here, "?3": at, "?4": JSON.stringify([id]) });
    }
    return { put, room, message, draw };
}

test("draws only the active server owner's messages and follows an ownership change", t => {
    const { put, message, draw } = fixture(t);
    assert.deepEqual(draw(), []);
    put("guilds", padded(guild), { properties: { id: guild, owner_id: owner } });
    assert.deepEqual(draw(), [[id]]);
    assert.deepEqual(draw({ at: "" }), [[id]]);
    assert.deepEqual(draw({ viewer: other }), []);
    assert.deepEqual(draw({ at: other }), []);
    assert.deepEqual(draw({ here: other }), []);
    message({ author: { id: other } });
    assert.deepEqual(draw(), []);
    put("guilds", padded(guild), { id: guild, owner_id: other });
    assert.deepEqual(draw(), [[id]]);
});

test("rejects conflicting guild cache shapes, invalid authors and ineligible messages", t => {
    const { put, message, room, draw } = fixture(t);
    put("guilds", padded(guild), { id: guild, owner_id: owner });
    put("guilds", guild, { properties: { id: guild, owner_id: owner } });
    assert.deepEqual(draw(), [[id]]);
    put("guilds", guild, { id: guild, owner_id: other });
    assert.deepEqual(draw(), []);
    put("guilds", guild, { id: guild, properties: { id: other, owner_id: owner }, owner_id: owner });
    assert.deepEqual(draw(), []);
    put("guilds", guild, { id: guild, owner_id: owner + "\0oops" });
    assert.deepEqual(draw(), []);
    put("guilds", guild, { id: guild, owner_id: owner, unavailable: true });
    assert.deepEqual(draw(), []);
    put("guilds", guild, { id: guild, owner_id: owner });
    for (const fields of [
        { author: { id: owner, bot: true } }, { author: { id: owner, system: true } },
        { id: other }, { channel_id: other }, { guild_id: other }, { webhook_id: other },
        { type: 6 }, { deleted: true }, { hidden: true }, { redacted: true }, { ephemeral: true },
        { flags: 64 }, { state: "SEND_FAILED" }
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
