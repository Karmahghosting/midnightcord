/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const query = readFileSync(new URL("../rendered-message-scope.sql", import.meta.url), "utf8")
    + readFileSync(new URL("../tone-indicators/src/content.sql", import.meta.url), "utf8");
const account = "123456789012345678";
const channel = "223456789012345678";
const guild = "323456789012345678";
const id = "423456789012345678";
const other = "523456789012345678";
const key = (left, right) => left.padStart(20, "0") + ":" + right.padStart(20, "0");

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    for (const table of ["meta", "channels", "messages"]) {
        db.exec("CREATE TABLE " + table + " (k TEXT PRIMARY KEY, v BLOB)");
    }
    function put(table, k, row) {
        db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)").run(k, Buffer.from(JSON.stringify(row)));
    }
    function message(fields = {}) {
        put("messages", key(channel, id), {
            id, channel_id: channel, guild_id: guild, type: 0, content: "Bonjour /j",
            author: { id: other, username: "not projected" }, ...fields
        });
    }
    put("meta", "me", { id: account });
    const statement = db.prepare(query);
    statement.setReturnArrays(true);
    function draw({ viewer = account, at = guild, here = channel } = {}) {
        return statement.all({ "?1": viewer, "?2": here, "?3": at, "?4": JSON.stringify([id]) });
    }
    return { put, message, draw };
}

test("projects only the text of the requested visible message for the active account and room", t => {
    const { put, draw, message } = fixture(t);
    put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0 });
    message();
    assert.deepEqual(draw(), [[id, "Bonjour /j"]]);
    assert.deepEqual(draw({ at: "" }), [[id, "Bonjour /j"]]);
    assert.deepEqual(draw({ viewer: other }), []);
    assert.deepEqual(draw({ here: other }), []);
    assert.deepEqual(draw({ at: other }), []);
    for (const fields of [
        { id: other }, { channel_id: other }, { guild_id: other },
        { type: 7 }, { hidden: true }, { deleted: true }, { redacted: true }, { unavailable: true },
        { ephemeral: true }, { flags: 64 }, { state: "SEND_FAILED" },
        { content: "" }, { content: "x".repeat(24_001) }, { content: "/j\u0000 /s" },
    ]) {
        message(fields);
        assert.deepEqual(draw(), []);
    }
});

test("supports a personal DM and rejects hidden or ambiguous channel rows", t => {
    const { put, draw, message } = fixture(t);
    put("channels", key("0", channel), { id: channel, type: 1 });
    message({ guild_id: null });
    assert.deepEqual(draw({ at: "" }), [[id, "Bonjour /j"]]);
    put("channels", key("0", channel), { id: channel, type: 1, hidden: true });
    assert.deepEqual(draw({ at: "" }), []);
    put("channels", key("0", channel), { id: channel, type: 1 });
    put("channels", key(guild, channel), { id: channel, guild_id: guild, type: 0 });
    assert.deepEqual(draw({ at: "" }), []);
});

test("the built-in vocabulary includes exactly the Classic definitions and aliases", () => {
    const classic = readFileSync(new URL("../../../src/plugins/toneIndicators/indicators.ts", import.meta.url), "utf8");
    const native = readFileSync(new URL("../tone-indicators/src/rules.rs", import.meta.url), "utf8");
    const classicEntries = Array.from(classic.matchAll(/^\s*(_?[\w]+): "([^"]+)",/gm),
        ([, name, value]) => [name.replace(/^_/, ""), value]);
    const nativeEntries = Array.from(native.matchAll(/^\s*\("([\w]+)", "([^"]+)"\),/gm),
        ([, name, value]) => [name, value]);
    assert.ok(classicEntries.length > 40);
    assert.deepEqual(Object.fromEntries(nativeEntries), Object.fromEntries(classicEntries));
});
