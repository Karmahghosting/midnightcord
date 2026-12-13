/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const activeSql = readFileSync(new URL("../typing-indicator/src/foreground.sql", import.meta.url), "utf8");
const selectionSql = readFileSync(new URL("../voice-channel-search/src/selection-cache.sql", import.meta.url), "utf8");
const owner = "100000000000000001";
const active = "100000000000000002";
const selected = "100000000000000003";
const guild = "100000000000000004";
const alternate = "100000000000000005";

function fixture(t) {
    const database = new DatabaseSync(":memory:");
    t.after(() => database.close());
    database.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT);");
    database.prepare("INSERT INTO meta(k, v) VALUES ('me', ?)").run(JSON.stringify({ id: owner }));
    const put = database.prepare("INSERT OR REPLACE INTO channels(k, v) VALUES (?, ?)");
    const query = database.prepare(`WITH active AS (${activeSql}${selectionSql}`);
    function store(guildId, channelId, value) {
        const key = guildId.padStart(20, "0") + ":" + channelId.padStart(20, "0");
        put.run(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    return {
        store,
        run(account = owner, visibleChannel = active, pickedChannel = selected) {
            return query.all({ 1: account, 2: visibleChannel, 3: pickedChannel })
                .map(row => [row.guild, row.selected_is_voice]);
        }
    };
}

test("the witness is limited to the exact foreground account and selected server channel", t => {
    const f = fixture(t);
    f.store(guild, active, { id: active, type: 0 });
    f.store(guild, selected, { id: selected, type: 2 });
    assert.deepEqual(f.run(), [[guild, 1]]);
    f.store(guild, selected, { id: selected, type: 13, guild_id: guild });
    assert.deepEqual(f.run(), [[guild, 1]]);
    assert.deepEqual(f.run(alternate), []);
    assert.deepEqual(f.run(owner, alternate), []);
    assert.deepEqual(f.run(owner, active, alternate), [[guild, 0]]);
});

test("the selected ID cannot grant a cross-server, text, unknown, hidden, or malformed row", t => {
    const f = fixture(t);
    f.store(guild, active, { id: active, type: 0 });
    f.store(alternate, selected, { id: selected, type: 2 });
    assert.deepEqual(f.run(), [[guild, 0]]);
    for (const fields of [
        { type: 0 }, { type: "2" }, { id: active }, { hidden: true }, { flags: 1 << 17 },
        { unavailable: true }, { redacted: true }, { deleted: true }, { deleted_at: "fixture" },
        { guild_id: alternate }
    ]) {
        f.store(guild, selected, { id: selected, type: 2, ...fields });
        assert.deepEqual(f.run(), [[guild, 0]]);
    }
    f.store(guild, selected, "{invalid");
    assert.deepEqual(f.run(), [[guild, 0]]);
    f.store(guild, selected, JSON.stringify({ id: selected, type: 2, padding: "x".repeat(262144) }));
    assert.deepEqual(f.run(), [[guild, 0]]);
});

test("DM, rejected active rows and ambiguous active keys cannot witness the current guild", t => {
    const f = fixture(t);
    f.store("0", active, { id: active, type: 1 });
    f.store(guild, selected, { id: selected, type: 2 });
    assert.deepEqual(f.run(), [[null, 0]]);
    f.store(guild, active, { id: active, type: 0 });
    assert.deepEqual(f.run().sort(), [[null, 0], [guild, 1]]);
    const other = fixture(t);
    other.store(guild, active, { id: active, type: 0, hidden: true });
    other.store(guild, selected, { id: selected, type: 13 });
    assert.deepEqual(other.run(), [[null, 0]]);
});
