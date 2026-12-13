/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../rendered-message-scope.sql", import.meta.url), "utf8")
    + readFileSync(new URL("../reply-timestamp/src/cache.sql", import.meta.url), "utf8");

const account = "123456789012345679";
const guild = "223456789012345679";
const channel = "323456789012345679";
const otherGuild = "423456789012345679";
const originalId = "523456789012345679";
const replyId = "623456789012345679";
const originalTime = "2026-03-29T04:05:06.129+02:00";
const replyTime = "2026-03-29T06:09:10+02:00";

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB NOT NULL)");
    }
    const pair = (first, second) => first.padStart(20, "0") + ":" + second.padStart(20, "0");
    const write = (table, key, value) => db
        .prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)")
        .run(key, Buffer.from(JSON.stringify(value)));
    const writeMessage = (id, value) => write("messages", pair(channel, id), value);
    const channelData = { id: channel, guild_id: guild, type: 0 };
    const original = {
        id: originalId, guild_id: guild, channel_id: channel, type: 0,
        timestamp: originalTime, content: "do not project this", author: { id: "753456789012345679" }
    };
    const reply = {
        id: replyId, guild_id: guild, channel_id: channel, type: 19, timestamp: replyTime, content: "nor this",
        message_reference: { type: 0, message_id: originalId, channel_id: channel, guild_id: guild }
    };
    write("meta", "me", { id: account });
    write("channels", pair(guild, channel), channelData);
    writeMessage(replyId, reply);
    const statement = db.prepare(query);
    statement.setReturnArrays(true);
    function inspect(activeAccount = account, activeGuild = guild, wanted = [replyId]) {
        return statement.all({ "?1": activeAccount, "?2": channel, "?3": activeGuild, "?4": JSON.stringify(wanted) });
    }
    return { db, channelData, original, reply, inspect, writeMessage, write, pair };
}

test("ReplyTimestamp uses only verified local timestamps for a visible reply", t => {
    const { channelData, original, inspect, writeMessage, write, pair } = fixture(t);
    const expected = [[replyId, replyTime, originalTime]];
    assert.deepEqual(inspect(), []);
    writeMessage(originalId, original);
    assert.deepEqual(inspect(), expected);
    assert.deepEqual(inspect(account, ""), expected);
    assert.deepEqual(inspect(account, guild, [originalId]), []);
    assert.deepEqual(inspect(account, otherGuild), []);
    assert.deepEqual(inspect(otherGuild, guild), []);
    write("channels", pair(guild, channel), { ...channelData, hidden: true });
    assert.deepEqual(inspect(), []);
    write("channels", pair(guild, channel), channelData);
    write("channels", pair(otherGuild, channel), { ...channelData, guild_id: otherGuild });
    assert.deepEqual(inspect(), []);
});

test("ReplyTimestamp prefers the verified cache row and suppresses ambiguous or deleted citations", t => {
    const { db, original, reply, inspect, writeMessage, pair } = fixture(t);
    const embedded = { ...reply, referenced_message: original };
    writeMessage(replyId, embedded);
    assert.deepEqual(inspect(), [[replyId, replyTime, originalTime]]);
    for (const patch of [
        { deleted: true }, { hidden: true }, { redacted: true }, { flags: 64 },
        { channel_id: otherGuild }, { guild_id: otherGuild }, { id: replyId }, { type: 6 }, { timestamp: 123 },
    ]) {
        writeMessage(originalId, { ...original, ...patch });
        assert.deepEqual(inspect(), []);
    }
    db.prepare("UPDATE messages SET v = ? WHERE k = ?").run(Buffer.from("{"), pair(channel, originalId));
    assert.deepEqual(inspect(), []);
    writeMessage(originalId, original);
    for (const patch of [
        { type: 0 }, { hidden: true }, { redacted: true }, { flags: 64 }, { referenced_message: null },
        { referenced_message: { ...original, id: replyId } },
        { message_reference: { ...reply.message_reference, message_id: replyId } },
        { message_reference: { ...reply.message_reference, type: 1 } },
        { message_reference: { ...reply.message_reference, channel_id: otherGuild } },
        { message_reference: { ...reply.message_reference, guild_id: otherGuild } },
    ]) {
        writeMessage(replyId, { ...embedded, ...patch });
        assert.deepEqual(inspect(), []);
    }
});
