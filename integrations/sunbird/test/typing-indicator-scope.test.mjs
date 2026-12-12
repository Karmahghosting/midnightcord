/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const query = readFileSync(new URL("../typing-indicator/src/foreground.sql", import.meta.url), "utf8");
const owner = "123456789012345678";
const channel = "234567890123456789";
const otherChannel = "334567890123456789";
const guild = "434567890123456789";
const otherGuild = "534567890123456789";

function fixture(t) {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE channels(k TEXT PRIMARY KEY, v TEXT);");
    const insert = db.prepare("INSERT OR REPLACE INTO channels(k, v) VALUES (?, ?)");
    db.prepare("INSERT INTO meta(k, v) VALUES ('me', ?)").run(JSON.stringify({ id: owner }));
    return {
        store(guildId = guild, channelId = channel, data = { id: channelId, guild_id: guildId, type: 0 }) {
            const key = guildId.padStart(20, "0") + ":" + channelId.padStart(20, "0");
            insert.run(key, typeof data === "string" ? data : JSON.stringify(data));
        },
        find(account = owner, exactChannel = channel) {
            return db.prepare(query).all({ 1: account, 2: exactChannel }).map(row => row.guild);
        }
    };
}

test("typing scope returns only the cached guild of the exact native channel and account", t => {
    const f = fixture(t);
    f.store(guild, channel, { id: channel, type: 0, name: "Synthetic only" });
    f.store(otherGuild, otherChannel);
    assert.deepEqual(f.find(), [guild]);
    assert.deepEqual(f.find(owner, otherChannel), [otherGuild]);
    assert.deepEqual(f.find(otherGuild), []);
    assert.deepEqual(f.find(owner, guild), []);
});

test("typing scope refuses DMs, hidden or stale channel rows and mismatched guild metadata", t => {
    const f = fixture(t);
    f.store("0", channel, { id: channel, type: 1 });
    assert.deepEqual(f.find(), [null]);
    const g = fixture(t);
    for (const fields of [
        { id: otherChannel }, { guild_id: otherGuild }, { guild_id: 1 }, { flags: 1 << 17 },
        { hidden: true }, { deleted: true }, { deleted_at: "fixture" }, { unavailable: true }, { redacted: true }, { type: 3 }
    ]) {
        g.store(guild, channel, { id: channel, guild_id: guild, type: 0, ...fields });
        assert.deepEqual(g.find(), [null]);
    }
    g.store(guild, channel, "{invalid");
    assert.deepEqual(g.find(), [null]);
});

test("ambiguous channel keys remain distinguishable so the component cannot take the first result", t => {
    const f = fixture(t);
    f.store();
    f.store(otherGuild, channel, "{invalid");
    assert.deepEqual(f.find().sort(), [guild, null]);
});
