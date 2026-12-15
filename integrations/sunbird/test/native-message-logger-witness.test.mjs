/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const roomQuery = readFileSync(new URL("../message-logger-native/src/scope.sql", import.meta.url), "utf8");
const query = roomQuery + readFileSync(new URL("../message-logger-native/src/witness.sql", import.meta.url), "utf8");
const account = "100000000000000001";
const channel = "100000000000000002";
const guild = "100000000000000003";
const message = "100000000000000004";
const author = "100000000000000005";
const other = "100000000000000006";
const edited = "2026-12-15T20:01:04.123456+00:00";
const channelKey = key(guild, channel);
const messageKey = key(channel, message);

function key(left, right) {
    return left.padStart(20, "0") + ":" + right.padStart(20, "0");
}

function fixture(t) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k, v); CREATE TABLE channels(k, v); CREATE TABLE messages(k, v);");
    const statement = database.prepare(query);
    const roomOnly = database.prepare(roomQuery + "SELECT 1 AS verified FROM scope");
    const owner = { id: account };
    const room = { id: channel, type: 0 };
    const row = { id: message, channel_id: channel, type: 0, author: { id: author }, content: "Bonjour", edited_timestamp: null };
    const tables = Object.fromEntries(["meta", "channels", "messages"].map(name => [
        name, { insert: database.prepare("INSERT INTO " + name + " VALUES (?, ?)"), remove: database.prepare("DELETE FROM " + name + " WHERE k = ?") }
    ]));
    const encode = value => value == null ? null : Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
    const write = (table, id, value, duplicate = false) => {
        if (!duplicate) tables[table].remove.run(id);
        tables[table].insert.run(id, encode(value));
    };
    const inspect = ({ localAccount = account, localChannel = channel, localGuild = guild, target = message, writer = author } = {}) => {
        const rows = statement.all({ 1: localAccount, 2: localChannel, 3: localGuild, 4: target, 5: writer });
        assert.equal(rows.length, 1);
        return { ...rows[0] };
    };
    write("meta", "me", owner);
    write("channels", channelKey, room);
    return {
        inspect,
        roomIsVerified: () => roomOnly.all({ 1: account, 2: channel, 3: guild }).length === 1,
        owner: value => write("meta", "me", value),
        room: (fields = {}, id = channelKey) => write("channels", id, { ...room, ...fields }),
        message: (fields = {}) => write("messages", messageKey, { ...row, ...fields }),
        raw: write
    };
}

const missing = state => ({ state, author: null, edited: null, content: null });
const verified = (content, revision = null, user = author) => ({ state: "verified", author: user, edited: revision, content });

test("the native MessageLogger witness projects only the selected account's exact message and known text revision", t => {
    const f = fixture(t);
    assert.deepEqual(f.inspect(), missing("absent"));
    f.message({ attachments: [{ filename: "secret.png", url: "https://example.invalid/private" }] });
    assert.deepEqual(f.inspect(), verified("Bonjour"));
    f.message({
        type: 19, guild_id: guild, content: "Café et musique 🎵", edited_timestamp: edited,
        author: { id: author, bot: true }
    });
    assert.deepEqual(f.inspect(), verified("Café et musique 🎵", edited));
    f.message({ author: { id: account }, content: "" });
    assert.deepEqual(f.inspect({ writer: account }), verified("", null, account));
    assert.deepEqual(f.inspect(), missing("invalid"));
    f.raw("messages", messageKey, null);
    assert.deepEqual(f.inspect(), missing("invalid"));
});

test("a missing or ambiguous text room never becomes evidence of a deletion", t => {
    const f = fixture(t);
    f.message();
    assert.equal(f.roomIsVerified(), true);
    for (const fields of [
        { id: other }, { guild_id: other }, { type: 1 }, { type: 2 }, { type: "0" },
        { nsfw: true }, { nsfw: "false" }, { hidden: true }, { deleted: 1 }, { deleted_at: edited },
        { unavailable: true }, { redacted: true }, { tombstone: true }, { tombstoned: true },
        { flags: 1 << 17 }, { flags: -1 }, { flags: "0" }
    ]) {
        f.room(fields);
        assert.equal(f.roomIsVerified(), false, JSON.stringify(fields));
        assert.deepEqual(f.inspect(), missing("unverified"), JSON.stringify(fields));
    }
    f.room();
    f.room({}, key(other, channel));
    assert.deepEqual(f.inspect(), missing("unverified"));
    f.raw("channels", key(other, channel), null);
    assert.deepEqual(f.inspect(), missing("unverified"));
});

test("unknown owners and noncanonical identity inputs cannot authorize either cache presence or absence", t => {
    const f = fixture(t);
    for (const fields of [
        { localAccount: other }, { localChannel: other }, { localGuild: other },
        { localAccount: "0" + account }, { localAccount: Number(account) }, { localAccount: null },
        { target: message + "\0" }, { target: "18446744073709551616" },
        { writer: author + " " }, { writer: "not-an-author" }
    ]) {
        assert.deepEqual(f.inspect(fields), missing("unverified"), JSON.stringify(fields));
    }
    f.owner({ id: other });
    assert.deepEqual(f.inspect(), missing("unverified"));
    f.owner({ id: account });
    f.raw("meta", "me", { id: account }, true);
    assert.deepEqual(f.inspect(), missing("unverified"));
});

test("malformed, hidden, mismatched and tombstoned exact rows are invalid even when they carry an excerpt", t => {
    const f = fixture(t);
    for (const fields of [
        { id: other }, { channel_id: other }, { guild_id: other }, { author: { id: other } },
        { type: 3 }, { type: "0" }, { author: { id: author, bot: 1 } }, { author: { id: author, system: true } },
        { webhook_id: other }, { hidden: true }, { expired: true }, { redacted: true }, { unavailable: true },
        { deleted: true }, { deleted_at: edited }, { tombstone: true }, { tombstoned: true },
        { flags: 1 << 3 }, { flags: 1 << 6 }, { flags: 1 << 7 }, { flags: 1 << 9 },
        { flags: 1 << 13 }, { flags: 1 << 14 }, { flags: 1 << 15 }, { flags: 1 << 17 },
        { flags: -1 }, { flags: "0" }, { edited_timestamp: 16 },
        { edited_timestamp: "not-a-date" }, { edited_timestamp: edited + "\0" }
    ]) {
        f.message(fields);
        assert.deepEqual(f.inspect(), missing("invalid"), JSON.stringify(fields));
    }
    for (const raw of ["{malformé", null]) {
        f.raw("messages", messageKey, raw);
        assert.deepEqual(f.inspect(), missing("invalid"));
    }
    f.message({ content: "x".repeat(262145) });
    assert.deepEqual(f.inspect(), missing("invalid"));
    f.message();
    f.raw("messages", messageKey, null, true);
    assert.deepEqual(f.inspect(), missing("invalid"));
});

test("duplicate JSON fields cannot provide a conflicting visibility or author witness", t => {
    const f = fixture(t);
    f.raw("meta", "me", `{"id":"${account}","id":"${other}"}`);
    assert.deepEqual(f.inspect(), missing("unverified"));
    f.owner({ id: account });

    f.raw("channels", channelKey, `{"id":"${channel}","type":0,"hidden":false,"hidden":true}`);
    assert.deepEqual(f.inspect(), missing("unverified"));
    f.room();

    const target = `"id":"${message}","channel_id":"${channel}","type":0,"content":"Bonjour"`;
    f.raw("messages", messageKey, `{${target},"author":{"id":"${author}"},"deleted":false,"deleted":true}`);
    assert.deepEqual(f.inspect(), missing("invalid"));
    f.raw("messages", messageKey, `{${target},"author":{"id":"${author}","id":"${other}"}}`);
    assert.deepEqual(f.inspect(), missing("invalid"));
});

test("missing and oversized body text never leaves the bounded metadata witness", t => {
    const f = fixture(t);
    for (const content of [undefined, null, { secret: true }, "x".repeat(4097), "é".repeat(2049), "visible\0sensitive"]) {
        f.message({ content, edited_timestamp: edited });
        assert.deepEqual(f.inspect(), verified(null, edited));
    }
    for (const content of ["x".repeat(4096), "é".repeat(2048)]) {
        f.message({ content });
        assert.deepEqual(f.inspect(), verified(content));
    }
    f.raw("messages", key(other, message), { content: "Unrelated row in another room" });
    assert.deepEqual(f.inspect(), verified("é".repeat(2048)));
});
